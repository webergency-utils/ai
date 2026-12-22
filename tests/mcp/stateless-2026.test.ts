import { describe, it, expect, vi } from 'vitest';
import
{
    MCPClient,
    MCPServer,
    InMemoryTransport,
    StreamableHTTPTransport,
    createMCPHttpHandler,
    SUPPORTED_PROTOCOL_VERSIONS,
    LATEST_PROTOCOL_VERSION,
    STATELESS_PROTOCOL_VERSION,
    LEGACY_LATEST_PROTOCOL_VERSION,
    MCP_META_KEYS,
    JSONRPC_INVALID_PARAMS,
    JSONRPC_METHOD_NOT_FOUND,
    MCP_SERVER_NOT_INITIALIZED,
    isStatelessProtocolVersion
} from '../../src/mcp/index.js';
import type { JSONRPCMessage, JSONRPCRequest, JSONRPCResponse } from '../../src/mcp/types.js';
import { SimpleExecutionContext } from '../../src/agent/context.js';
import { SpanImpl } from '../../src/trace/span.js';

const URL_ = 'https://srv.example/mcp';

type Reply = ( request: JSONRPCRequest ) => Record<string, unknown> | undefined;

interface FakePeer
{
    received : JSONRPCMessage[]
    client   : MCPClient
    clientT  : InMemoryTransport
    serverT  : InMemoryTransport
}

async function createFakePeer( replies: Record<string, Reply> ): Promise<FakePeer>
{
    const [ clientT, serverT ] = InMemoryTransport.createPair();
    const received: JSONRPCMessage[] = [];

    await serverT.connect();
    serverT.onMessage( async ( message ) =>
    {
        received.push( message );

        if( !( 'method' in message ) || !( 'id' in message ) || message.id === undefined )
        {
            return;
        }

        const reply = replies[message.method]?.( message as JSONRPCRequest );

        if( reply )
        {
            await serverT.send( { jsonrpc : '2.0', id : message.id, ...reply } as JSONRPCResponse );
        }
    } );

    return { received, client : new MCPClient( clientT ), clientT, serverT };
}

interface RecordedRequest
{
    method  : string
    headers : Headers
    body?   : JSONRPCRequest
}

function makeRichServer(): MCPServer
{
    const server = new MCPServer( { name : 'edge-srv', version : '2.0.0' } );

    server.registerTool(
        {
            name        : 'echo',
            description : 'echoes text',
            parameters  : { type : 'object', properties : { text : { type : 'string' } } }
        },
        async ( args ) =>
        {
            return `echo:${String( args.text )}`;
        }
    );

    server.registerPrompt(
        {
            name        : 'greet',
            description : 'greets a user',
            arguments   : [ { name : 'who', required : true } ]
        },
        ( args ) =>
        {
            return [ { role : 'user', content : { type : 'text', text : `hello ${args.who}` } } ];
        }
    );

    server.registerResource(
        { uri : 'info://status', name : 'status', mimeType : 'text/plain' },
        () => {return 'ok';}
    );

    return server;
}

describe( 'MCP 2026 protocol constants', () =>
{
    it( 'puts 2026-07-28 first while preserving legacy latest 2025-11-25', () =>
    {
        expect( SUPPORTED_PROTOCOL_VERSIONS ).toEqual( [
            '2026-07-28',
            '2025-11-25',
            '2025-06-18',
            '2025-03-26',
            '2024-11-05'
        ] );
        expect( LATEST_PROTOCOL_VERSION ).toBe( '2026-07-28' );
        expect( STATELESS_PROTOCOL_VERSION ).toBe( '2026-07-28' );
        expect( LEGACY_LATEST_PROTOCOL_VERSION ).toBe( '2025-11-25' );
        expect( isStatelessProtocolVersion( '2026-07-28' ) ).toBe( true );
        expect( isStatelessProtocolVersion( '2025-11-25' ) ).toBe( false );
        expect( isStatelessProtocolVersion( undefined ) ).toBe( false );
        expect( isStatelessProtocolVersion( 20260728 ) ).toBe( false );
        expect( MCP_META_KEYS ).toEqual( {
            PROTOCOL_VERSION    : 'io.modelcontextprotocol/protocolVersion',
            CLIENT_INFO         : 'io.modelcontextprotocol/clientInfo',
            CLIENT_CAPABILITIES : 'io.modelcontextprotocol/clientCapabilities'
        } );
    } );
} );

describe( 'MCPServer server/discover and stateless _meta', () =>
{
    it( 'answers server/discover before initialize with supported versions and capabilities', async () =>
    {
        const server = makeRichServer();
        const connection = server.createConnection();

        const res = await server.handleMessage(
            { jsonrpc : '2.0', id : 1, method : 'server/discover' },
            undefined,
            connection
        );

        expect( res?.error ).toBeUndefined();
        expect( res?.result ).toEqual( {
            protocolVersions : [ ...SUPPORTED_PROTOCOL_VERSIONS ],
            capabilities     : { tools : {}, resources : {}, prompts : {} },
            serverInfo       : { name : 'edge-srv', version : '2.0.0' }
        } );
        expect( connection.initialized ).toBe( false );
    } );

    it( 'allows requests carrying valid stateless _meta without initialize', async () =>
    {
        const server = makeRichServer();
        const connection = server.createConnection();

        const res = await server.handleMessage(
            {
                jsonrpc : '2.0',
                id      : 2,
                method  : 'tools/call',
                params :
                    {
                        name      : 'echo',
                        arguments : { text : 'hi' },
                        _meta     : { [MCP_META_KEYS.PROTOCOL_VERSION] : STATELESS_PROTOCOL_VERSION }
                    }
            },
            undefined,
            connection
        );

        expect( res?.error ).toBeUndefined();
        expect( ( res?.result as { content: Array<{ text: string }> } ).content[0].text ).toBe( 'echo:hi' );
        expect( connection.initialized ).toBe( false );
    } );

    it.each( [
        [ 'legacy version string', '2025-11-25' ],
        [ 'unknown version string', '1999-01-01' ],
        [ 'non-string value', 2026 ]
    ] )( 'rejects invalid stateless _meta version (%s) with -32602', async ( _label, badVersion ) =>
    {
        const server = makeRichServer();
        const connection = server.createConnection();

        const res = await server.handleMessage(
            {
                jsonrpc : '2.0',
                id      : 3,
                method  : 'tools/list',
                params :
                    {
                        _meta : { [MCP_META_KEYS.PROTOCOL_VERSION] : badVersion }
                    }
            },
            undefined,
            connection
        );

        expect( res?.error?.code ).toBe( JSONRPC_INVALID_PARAMS );
        expect( res?.error?.message ).toContain( String( badVersion ) );
    } );

    it( 'still gates non-stateless requests on an uninitialized connection', async () =>
    {
        const server = makeRichServer();
        const connection = server.createConnection();

        const res = await server.handleMessage(
            { jsonrpc : '2.0', id : 4, method : 'tools/list' },
            undefined,
            connection
        );

        expect( res?.error?.code ).toBe( MCP_SERVER_NOT_INITIALIZED );
    } );
} );

describe( 'MCPClient stateless and auto modes (InMemoryTransport)', () =>
{
    it( 'connects statelessly via server/discover, skips initialize, and attaches _meta without clobbering trace ids', async () =>
    {
        const server = makeRichServer();
        const [ clientT, serverT ] = InMemoryTransport.createPair();
        const seenRequests: JSONRPCRequest[] = [];

        const originalOnMessage = serverT.onMessage.bind( serverT );
        serverT.onMessage = ( handler ) =>
        {
            originalOnMessage( ( message ) =>
            {
                if( 'method' in message )
                {
                    seenRequests.push( message as JSONRPCRequest );
                }

                handler( message );
            } );
        };

        const setProtocolVersion = vi.fn();
        const setStatelessMode = vi.fn();
        ( clientT as unknown as { setProtocolVersion: typeof setProtocolVersion, setStatelessMode: typeof setStatelessMode } ).setProtocolVersion = setProtocolVersion;
        ( clientT as unknown as { setProtocolVersion: typeof setProtocolVersion, setStatelessMode: typeof setStatelessMode } ).setStatelessMode = setStatelessMode;

        await server.connect( serverT );

        const client = new MCPClient( clientT );
        await client.connect( { mode : 'stateless' } );

        expect( client.negotiatedVersion ).toBe( STATELESS_PROTOCOL_VERSION );
        expect( client.serverCapabilities ).toEqual( { tools : {}, resources : {}, prompts : {} } );
        expect( client.serverInfo ).toEqual( { name : 'edge-srv', version : '2.0.0' } );
        expect( setProtocolVersion ).toHaveBeenCalledWith( STATELESS_PROTOCOL_VERSION );
        expect( setStatelessMode ).toHaveBeenCalledWith( true );

        const span = new SpanImpl( 'parent', { traceId : 'trace-123', kind : 'agent' } );
        const ctx = new SimpleExecutionContext( { traceId : 'trace-123', activeSpan : span } );
        const toolResult = await client.callTool( 'echo', { text : 'world' }, { context : ctx } );
        expect( toolResult.content[0].text ).toBe( 'echo:world' );

        await client.ping();

        const methods = seenRequests.map( ( r ) => {return r.method;} );
        expect( methods ).toEqual( [ 'server/discover', 'tools/call', 'ping' ] );

        const discoverReq = seenRequests[0];
        expect( discoverReq.params ).toBeUndefined();

        const callMeta = seenRequests[1].params?._meta as Record<string, unknown>;
        expect( callMeta ).toMatchObject( {
            traceId                             : 'trace-123',
            parentSpanId                        : expect.any( String ),
            [MCP_META_KEYS.PROTOCOL_VERSION]    : STATELESS_PROTOCOL_VERSION,
            [MCP_META_KEYS.CLIENT_CAPABILITIES] : {},
            [MCP_META_KEYS.CLIENT_INFO]         : { name : '@webergency-utils/ai', version : '0.1.0' }
        } );
        expect( toolResult._meta?.spans?.[0]?.parentSpanId ).toBe( callMeta.parentSpanId );

        const pingMeta = seenRequests[2].params?._meta as Record<string, unknown>;
        expect( pingMeta ).toEqual( {
            [MCP_META_KEYS.PROTOCOL_VERSION]    : STATELESS_PROTOCOL_VERSION,
            [MCP_META_KEYS.CLIENT_CAPABILITIES] : {},
            [MCP_META_KEYS.CLIENT_INFO]         : { name : '@webergency-utils/ai', version : '0.1.0' }
        } );
    } );

    it( 'rejects stateless connect when server/discover omits 2026-07-28', async () =>
    {
        const peer = await createFakePeer( {
            'server/discover' : () =>
            {
                return {
                    result :
                        {
                            protocolVersions : [ '2025-11-25' ],
                            capabilities     : { tools : {} }
                        }
                };
            }
        } );

        await expect( peer.client.connect( { mode : 'stateless' } ) ).rejects.toMatchObject( {
            code : 'MCP_PROTOCOL_VERSION_UNSUPPORTED'
        } );
    } );

    it.each( [
        [ 'missing protocolVersions', { capabilities : {} } ],
        [ 'missing capabilities', { protocolVersions : [ STATELESS_PROTOCOL_VERSION ] } ],
        [ 'malformed serverInfo', { protocolVersions : [ STATELESS_PROTOCOL_VERSION ], capabilities : {}, serverInfo : 'bad' } ],
        [ 'non-string instructions', { protocolVersions : [ STATELESS_PROTOCOL_VERSION ], capabilities : {}, instructions : 42 } ]
    ] )( 'rejects malformed server/discover (%s) with MCP_PROTOCOL_ERROR', async ( _label, result ) =>
    {
        const peer = await createFakePeer( {
            'server/discover' : () => {return { result };}
        } );

        await expect( peer.client.connect( { mode : 'stateless' } ) ).rejects.toMatchObject( {
            code : 'MCP_PROTOCOL_ERROR'
        } );
    } );

    it( 'surfaces JSON-RPC error from server/discover in stateless mode and closes transport', async () =>
    {
        const peer = await createFakePeer( {
            'server/discover' : () => {return { error : { code : JSONRPC_METHOD_NOT_FOUND, message : 'nope' } };}
        } );
        const closed = vi.spyOn( peer.clientT, 'close' );

        await expect( peer.client.connect( { mode : 'stateless' } ) ).rejects.toMatchObject( {
            code : 'MCP_CLIENT_ERROR'
        } );
        expect( closed ).toHaveBeenCalled();
    } );

    it( 'auto mode enters stateless mode when server supports 2026-07-28', async () =>
    {
        const server = makeRichServer();
        const [ clientT, serverT ] = InMemoryTransport.createPair();
        await server.connect( serverT );

        const client = new MCPClient( clientT );
        await client.connect( { mode : 'auto' } );

        expect( client.negotiatedVersion ).toBe( STATELESS_PROTOCOL_VERSION );
        expect( ( await client.listTools() ).map( ( t ) => {return t.name;} ) ).toEqual( [ 'echo' ] );
    } );

    it.each( [
        [ 'JSONRPC_METHOD_NOT_FOUND (-32601)', JSONRPC_METHOD_NOT_FOUND ],
        [ 'MCP_SERVER_NOT_INITIALIZED (-32002)', MCP_SERVER_NOT_INITIALIZED ]
    ] )( 'auto mode falls back to stateful 2025-11-25 on %s', async ( _label, errorCode ) =>
    {
        const peer = await createFakePeer( {
            'server/discover' : () => {return { error : { code : errorCode, message : 'fallback' } };},
            initialize        : () =>
            {
                return {
                    result :
                        {
                            protocolVersion : LEGACY_LATEST_PROTOCOL_VERSION,
                            capabilities    : { tools : {} },
                            serverInfo      : { name : 'legacy', version : '1.0' }
                        }
                };
            }
        } );

        await peer.client.connect( { mode : 'auto' } );

        expect( peer.client.negotiatedVersion ).toBe( LEGACY_LATEST_PROTOCOL_VERSION );
        const methods = peer.received.map( ( m ) => {return 'method' in m ? m.method : '';} );
        expect( methods ).toEqual( [ 'server/discover', 'initialize', 'notifications/initialized' ] );
    } );

    it( 'auto mode falls back to stateful initialize when server/discover omits 2026-07-28', async () =>
    {
        const peer = await createFakePeer( {
            'server/discover' : () =>
            {
                return {
                    result :
                        {
                            protocolVersions : [ LEGACY_LATEST_PROTOCOL_VERSION ],
                            capabilities     : { tools : {} }
                        }
                };
            },
            initialize : () =>
            {
                return {
                    result :
                        {
                            protocolVersion : LEGACY_LATEST_PROTOCOL_VERSION,
                            capabilities    : { tools : {} }
                        }
                };
            }
        } );

        await peer.client.connect( { mode : 'auto' } );

        expect( peer.client.negotiatedVersion ).toBe( LEGACY_LATEST_PROTOCOL_VERSION );
        const methods = peer.received.map( ( m ) => {return 'method' in m ? m.method : '';} );
        expect( methods ).toEqual( [ 'server/discover', 'initialize', 'notifications/initialized' ] );
    } );

    it( 'auto mode does not swallow unrelated discover errors', async () =>
    {
        const peer = await createFakePeer( {
            'server/discover' : () => {return { error : { code : -32603, message : 'internal' } };}
        } );

        await expect( peer.client.connect( { mode : 'auto' } ) ).rejects.toMatchObject( {
            code : 'MCP_CLIENT_ERROR'
        } );
    } );
} );

describe( 'StreamableHTTPTransport & createMCPHttpHandler stateless 2026-07-28', () =>
{
    it( 'works with sessions:true, emits Mcp-Method/Mcp-Name, omits Mcp-Session-Id/GET/DELETE', async () =>
    {
        const server = makeRichServer();
        const handler = createMCPHttpHandler( server, { sessions : true } );
        const recorded: RecordedRequest[] = [];

        const fetchImpl = ( async ( url: unknown, init?: RequestInit ) =>
        {
            const req = new Request( String( url ), init );
            const bodyText = init?.body && typeof init.body === 'string' ? init.body : undefined;
            recorded.push( {
                method  : req.method,
                headers : new Headers( req.headers ),
                body    : bodyText ? JSON.parse( bodyText ) as JSONRPCRequest : undefined
            } );

            return handler( req );
        } ) as unknown as typeof fetch;

        const transport = new StreamableHTTPTransport( URL_, { fetch : fetchImpl, listen : true } );
        const client = new MCPClient( transport );

        await client.connect( { mode : 'stateless' } );

        expect( client.negotiatedVersion ).toBe( STATELESS_PROTOCOL_VERSION );
        expect( transport.sessionId ).toBeUndefined();

        expect( ( await client.listTools() ).map( ( t ) => {return t.name;} ) ).toEqual( [ 'echo' ] );
        expect( ( await client.callTool( 'echo', { text : 'edge' } ) ).content[0].text ).toBe( 'echo:edge' );
        expect( ( await client.getPrompt( 'greet', { who : 'dev' } ) ).messages[0].content.text ).toBe( 'hello dev' );

        await client.close();

        expect( recorded.every( ( r ) => {return r.method === 'POST';} ) ).toBe( true );
        expect( recorded.every( ( r ) => {return r.headers.get( 'mcp-session-id' ) === null;} ) ).toBe( true );

        const [ discover, listTools, callTool, getPrompt ] = recorded;
        expect( discover.body?.method ).toBe( 'server/discover' );

        expect( listTools.headers.get( 'mcp-protocol-version' ) ).toBe( STATELESS_PROTOCOL_VERSION );
        expect( listTools.headers.get( 'mcp-method' ) ).toBe( 'tools/list' );
        expect( listTools.headers.get( 'mcp-name' ) ).toBeNull();

        expect( callTool.headers.get( 'mcp-protocol-version' ) ).toBe( STATELESS_PROTOCOL_VERSION );
        expect( callTool.headers.get( 'mcp-method' ) ).toBe( 'tools/call' );
        expect( callTool.headers.get( 'mcp-name' ) ).toBe( 'echo' );

        expect( getPrompt.headers.get( 'mcp-protocol-version' ) ).toBe( STATELESS_PROTOCOL_VERSION );
        expect( getPrompt.headers.get( 'mcp-method' ) ).toBe( 'prompts/get' );
        expect( getPrompt.headers.get( 'mcp-name' ) ).toBe( 'greet' );
    } );

    it( 'allows stateless POSTs without Mcp-Session-Id when sessions:true and still guards non-stateless POSTs', async () =>
    {
        const handler = createMCPHttpHandler( makeRichServer(), { sessions : true } );

        const post = ( body: unknown, headers: Record<string, string> = {} ): Promise<Response> =>
        {
            return handler( new Request( URL_, {
                method  : 'POST',
                headers : { 'content-type' : 'application/json', accept : 'application/json, text/event-stream', ...headers },
                body    : JSON.stringify( body )
            } ) );
        };

        // 1. server/discover without session or header
        const discoverRes = await post( { jsonrpc : '2.0', id : 1, method : 'server/discover' } );
        expect( discoverRes.status ).toBe( 200 );
        expect( ( await discoverRes.json() ).result.protocolVersions ).toContain( STATELESS_PROTOCOL_VERSION );

        // 2. Stateless header without session
        const headerRes = await post(
            { jsonrpc : '2.0', id : 2, method : 'tools/list' },
            { 'mcp-protocol-version' : STATELESS_PROTOCOL_VERSION }
        );
        expect( headerRes.status ).toBe( 200 );
        expect( ( await headerRes.json() ).result.tools ).toHaveLength( 1 );

        // 3. Stateless _meta without header or session
        const metaRes = await post( {
            jsonrpc : '2.0',
            id      : 3,
            method  : 'tools/list',
            params  : { _meta : { [MCP_META_KEYS.PROTOCOL_VERSION] : STATELESS_PROTOCOL_VERSION } }
        } );
        expect( metaRes.status ).toBe( 200 );
        expect( ( await metaRes.json() ).result.tools ).toHaveLength( 1 );

        // 4. All-stateless batch without header or session
        const batchRes = await post( [
            { jsonrpc : '2.0', id : 4, method : 'server/discover' },
            {
                jsonrpc : '2.0',
                id      : 5,
                method  : 'tools/list',
                params  : { _meta : { [MCP_META_KEYS.PROTOCOL_VERSION] : STATELESS_PROTOCOL_VERSION } }
            }
        ] );
        expect( batchRes.status ).toBe( 200 );
        expect( await batchRes.json() ).toHaveLength( 2 );

        // 5. Non-stateless request still requires Mcp-Session-Id
        const missingSession = await post( { jsonrpc : '2.0', id : 6, method : 'tools/list' } );
        expect( missingSession.status ).toBe( 400 );

        // 6. Mixed batch without header or session still requires Mcp-Session-Id
        const mixedBatch = await post( [
            { jsonrpc : '2.0', id : 7, method : 'server/discover' },
            { jsonrpc : '2.0', id : 8, method : 'tools/list' }
        ] );
        expect( mixedBatch.status ).toBe( 400 );

        // 7. Invalid _meta version with stateless header returns -32602
        const badMeta = await post(
            {
                jsonrpc : '2.0',
                id      : 9,
                method  : 'tools/list',
                params  : { _meta : { [MCP_META_KEYS.PROTOCOL_VERSION] : '1999-01-01' } }
            },
            { 'mcp-protocol-version' : STATELESS_PROTOCOL_VERSION }
        );
        expect( badMeta.status ).toBe( 200 );
        expect( ( await badMeta.json() ).error.code ).toBe( JSONRPC_INVALID_PARAMS );
    } );

    it( 'suppresses DELETE on close() even if a session id had been set before setStatelessMode(true)', async () =>
    {
        const recorded: string[] = [];
        const fetchImpl = ( async ( _url: unknown, init?: RequestInit ) =>
        {
            recorded.push( init?.method ?? 'GET' );

            return new Response(
                JSON.stringify( { jsonrpc : '2.0', id : 1, result : {} } ),
                { status : 200, headers : { 'content-type' : 'application/json', 'mcp-session-id' : 'sid-1' } }
            );
        } ) as unknown as typeof fetch;

        const transport = new StreamableHTTPTransport( URL_, { fetch : fetchImpl } );
        await transport.connect();
        await transport.send( { jsonrpc : '2.0', id : 1, method : 'initialize', params : {} } );
        expect( transport.sessionId ).toBe( 'sid-1' );

        transport.setProtocolVersion( STATELESS_PROTOCOL_VERSION );
        transport.setStatelessMode( true );
        expect( transport.sessionId ).toBeUndefined();

        await transport.close();
        expect( recorded ).toEqual( [ 'POST' ] );
    } );
} );
