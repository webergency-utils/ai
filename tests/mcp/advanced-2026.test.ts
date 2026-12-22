import { describe, it, expect, vi } from 'vitest';
import { MCP_EXTENSIONS, MCP_META_KEYS, JSONRPC_INVALID_PARAMS, JSONRPC_METHOD_NOT_FOUND, JSONRPC_INTERNAL_ERROR } from '../../src/mcp/protocol.js';
import { SubscriptionManager, parseSubscriptionFilter } from '../../src/mcp/subscriptions.js';
import { validateElicitationRequest, validateElicitationResult, createElicitationRequest } from '../../src/mcp/elicitation.js';
import { MCPTaskManager, formatToolResult } from '../../src/mcp/tasks.js';
import { MCPServer } from '../../src/mcp/server.js';
import { MCPClient, InMemoryTransport } from '../../src/mcp/client.js';
import { createMCPHttpHandler } from '../../src/mcp/http-handler.js';
import { StreamableHTTPTransport } from '../../src/mcp/http-transport.js';
import type { JSONRPCNotification, JSONRPCRequest, MCPTaskHandle } from '../../src/mcp/types.js';

const ENDPOINT = 'https://mcp.example/endpoint';

function waitTick( ms = 15 ): Promise<void>
{
    return new Promise( ( resolve ) => {setTimeout( resolve, ms );} );
}

async function connectInMemory(
    server: MCPServer,
    clientOptions?: ConstructorParameters<typeof MCPClient>[1],
    connectOptions?: Parameters<MCPClient['connect']>[0]
)
{
    const [ clientT, serverT ] = InMemoryTransport.createPair();
    const client = new MCPClient( clientT, clientOptions );

    await server.connect( serverT );
    await client.connect( connectOptions );

    return { client, clientT, serverT };
}

describe( 'MCP 2026 extensions constants', () =>
{
    it( 'exports canonical extension identifiers', () =>
    {
        expect( MCP_EXTENSIONS ).toEqual( {
            TASKS         : 'io.modelcontextprotocol/tasks',
            ELICITATION   : 'io.modelcontextprotocol/elicitation',
            SUBSCRIPTIONS : 'io.modelcontextprotocol/subscriptions'
        } );
    } );
} );

describe( 'SubscriptionManager & parseSubscriptionFilter', () =>
{
    it( 'validates subscription filters strictly', () =>
    {
        expect( parseSubscriptionFilter( undefined ) ).toEqual( { ok : true, filter : {} } );
        expect( parseSubscriptionFilter( null ) ).toEqual( { ok : true, filter : {} } );
        expect( parseSubscriptionFilter( [] ).ok ).toBe( false );
        expect( parseSubscriptionFilter( 'bad' ).ok ).toBe( false );
        expect( parseSubscriptionFilter( { resourceSubscriptions : 'file:///a' } ).ok ).toBe( false );
        expect( parseSubscriptionFilter( { resourceSubscriptions : [ '' ] } ).ok ).toBe( false );
        expect( parseSubscriptionFilter( { toolListChanged : 'yes' } ).ok ).toBe( false );
        expect( parseSubscriptionFilter( { resourceListChanged : 1 } ).ok ).toBe( false );
        expect( parseSubscriptionFilter( { promptListChanged : {} } ).ok ).toBe( false );

        const valid = parseSubscriptionFilter( {
            resourceSubscriptions : [ 'file:///a.md' ],
            toolListChanged       : true,
            resourceListChanged   : false,
            promptListChanged     : true
        } );

        expect( valid ).toEqual( {
            ok     : true,
            filter : {
                resourceSubscriptions : [ 'file:///a.md' ],
                toolListChanged       : true,
                resourceListChanged   : false,
                promptListChanged     : true
            }
        } );
    } );

    it( 'matches filters accurately, unsubscribes, and swallows listener errors', () =>
    {
        const mgr = new SubscriptionManager();
        const receivedA: JSONRPCNotification[] = [];
        const receivedB: JSONRPCNotification[] = [];

        const idThrow = mgr.subscribe( {
            resourceSubscriptions : [ 'file:///a.md' ],
            toolListChanged       : true
        }, () =>
        {
            throw new Error( 'listener closed' );
        } );

        const idA = mgr.subscribe( {
            resourceSubscriptions : [ 'file:///a.md' ],
            toolListChanged       : true
        }, ( n ) => {receivedA.push( n );} );

        const idB = mgr.subscribe( {
            resourceSubscriptions : [ 'file:///b.md' ],
            resourceListChanged   : true,
            promptListChanged     : true
        }, ( n ) => {receivedB.push( n );} );

        expect( mgr.size ).toBe( 3 );

        mgr.notifyResourceUpdated( 'file:///a.md' );
        mgr.notifyResourceUpdated( 'file:///c.md' );
        mgr.notifyListChanged( 'tools' );
        mgr.notifyListChanged( 'resources' );
        mgr.notifyListChanged( 'prompts' );

        expect( receivedA ).toEqual( [
            { jsonrpc : '2.0', method : 'notifications/resources/updated', params : { uri : 'file:///a.md', subscriptionId : idA } },
            { jsonrpc : '2.0', method : 'notifications/tools/list_changed', params : { subscriptionId : idA } }
        ] );
        expect( receivedB ).toEqual( [
            { jsonrpc : '2.0', method : 'notifications/resources/list_changed', params : { subscriptionId : idB } },
            { jsonrpc : '2.0', method : 'notifications/prompts/list_changed', params : { subscriptionId : idB } }
        ] );

        expect( mgr.unsubscribe( idThrow ) ).toBe( true );
        expect( mgr.unsubscribe( 'missing' ) ).toBe( false );
        expect( mgr.size ).toBe( 2 );

        mgr.clear();
        expect( mgr.size ).toBe( 0 );
    } );
} );

describe( 'subscriptions/listen over InMemoryTransport and HTTP SSE', () =>
{
    it( 'streams filtered notifications over InMemoryTransport and cleans up on close', async () =>
    {
        const server = new MCPServer( { subscriptions : true } );
        const { client } = await connectInMemory( server );

        expect( client.serverCapabilities?.subscriptions ).toEqual( {} );

        const events: JSONRPCNotification[] = [];
        const sub = await client.listenSubscriptions(
            { resourceSubscriptions : [ 'doc://spec' ], toolListChanged : true },
            ( n ) => {events.push( n );}
        );

        expect( typeof sub.subscriptionId ).toBe( 'string' );
        expect( server.subscriptionCount ).toBe( 1 );

        server.notifyResourceUpdated( 'doc://other' );
        server.notifyResourceUpdated( 'doc://spec' );
        server.notifyListChanged( 'tools' );
        server.notifyListChanged( 'prompts' );

        await waitTick();

        expect( events ).toEqual( [
            { jsonrpc : '2.0', method : 'notifications/resources/updated', params : { uri : 'doc://spec', subscriptionId : sub.subscriptionId } },
            { jsonrpc : '2.0', method : 'notifications/tools/list_changed', params : { subscriptionId : sub.subscriptionId } }
        ] );

        sub.close();
        sub.close();
        await waitTick();

        expect( server.subscriptionCount ).toBe( 0 );
        await client.close();
    } );

    it( 'cleans up active subscriptions when InMemoryTransport closes', async () =>
    {
        const server = new MCPServer();
        const { client, serverT } = await connectInMemory( server );

        await client.listenSubscriptions( { toolListChanged : true }, () => {} );
        expect( server.subscriptionCount ).toBe( 1 );

        await serverT.close();
        expect( server.subscriptionCount ).toBe( 0 );
        await client.close();
    } );

    it( 'returns JSON-RPC error on invalid subscriptions/unsubscribe params', async () =>
    {
        const server = new MCPServer();
        const res = await server.handleMessage( { jsonrpc : '2.0', id : 1, method : 'subscriptions/unsubscribe', params : {} } );
        expect( res?.error?.code ).toBe( JSONRPC_INVALID_PARAMS );

        const badListen = await server.handleMessage( { jsonrpc : '2.0', id : 2, method : 'subscriptions/listen', params : { toolListChanged : 'no' } } );
        expect( badListen?.error?.code ).toBe( JSONRPC_INVALID_PARAMS );
    } );

    it( 'streams SSE notifications via HTTP handler and StreamableHTTPTransport', async () =>
    {
        const server = new MCPServer( { subscriptions : true } );
        const handler = createMCPHttpHandler( server, { sessions : true } );

        const transport = new StreamableHTTPTransport( ENDPOINT, {
            fetch : ( input, init ) =>
            {
                return handler( new Request( input, init ) );
            }
        } );
        const client = new MCPClient( transport );
        await client.connect();

        const received: JSONRPCNotification[] = [];
        const sub = await client.listenSubscriptions(
            { resourceSubscriptions : [ 'doc://live' ], resourceListChanged : true },
            ( n ) => {received.push( n );}
        );

        expect( server.subscriptionCount ).toBe( 1 );

        server.notifyResourceUpdated( 'doc://live' );
        server.notifyResourceUpdated( 'doc://ignored' );
        server.notifyListChanged( 'resources' );

        await waitTick( 30 );

        expect( received ).toEqual( [
            { jsonrpc : '2.0', method : 'notifications/resources/updated', params : { uri : 'doc://live', subscriptionId : sub.subscriptionId } },
            { jsonrpc : '2.0', method : 'notifications/resources/list_changed', params : { subscriptionId : sub.subscriptionId } }
        ] );

        sub.close();
        await waitTick( 30 );

        expect( server.subscriptionCount ).toBe( 0 );
        await client.close();
    } );

    it( 'rejects uninitialized session and invalid filter on HTTP SSE subscriptions/listen', async () =>
    {
        const server = new MCPServer();
        const handler = createMCPHttpHandler( server, { sessions : true } );

        // Missing initialize -> stateless call with invalid filter
        const badFilterRes = await handler( new Request( ENDPOINT, {
            method  : 'POST',
            headers : {
                'content-type' : 'application/json',
                accept         : 'text/event-stream'
            },
            body : JSON.stringify( {
                jsonrpc : '2.0',
                id      : 1,
                method  : 'subscriptions/listen',
                params  : {
                    resourceSubscriptions : [ 123 ],
                    _meta                 : { [MCP_META_KEYS.PROTOCOL_VERSION] : '2026-07-28' }
                }
            } )
        } ) );

        const badFilterJson = await badFilterRes.json();
        expect( badFilterJson.error.code ).toBe( JSONRPC_INVALID_PARAMS );

        // Already-aborted request signal should clean up immediately
        const abortedController = new AbortController();
        abortedController.abort();

        const abortedRes = await handler( new Request( ENDPOINT, {
            method  : 'POST',
            headers : { 'content-type' : 'application/json', accept : 'text/event-stream' },
            signal  : abortedController.signal,
            body    : JSON.stringify( {
                jsonrpc : '2.0',
                id      : 2,
                method  : 'subscriptions/listen',
                params  : {
                    toolListChanged : true,
                    _meta           : { [MCP_META_KEYS.PROTOCOL_VERSION] : '2026-07-28' }
                }
            } )
        } ) );

        expect( abortedRes.status ).toBe( 200 );
        expect( server.subscriptionCount ).toBe( 0 );
    } );

    it( 'covers StreamableHTTPTransport.openSubscriptionStream error & edge paths', async () =>
    {
        const req: JSONRPCRequest = { jsonrpc : '2.0', id : 1, method : 'subscriptions/listen', params : {} };

        const disconnected = new StreamableHTTPTransport( ENDPOINT );
        await expect( disconnected.openSubscriptionStream( req, () => {} ) ).rejects.toThrow( /not connected/i );

        const aborted = new AbortController();
        aborted.abort();
        const connected = new StreamableHTTPTransport( ENDPOINT, {
            fetch : async () => {return new Response( '', { status : 200 } );}
        } );
        await connected.connect();
        await expect( connected.openSubscriptionStream( req, () => {}, aborted.signal ) ).rejects.toThrow( /aborted/i );

        // Non-OK status
        const httpErr = new StreamableHTTPTransport( ENDPOINT, {
            fetch : async () => {return new Response( 'nope', { status : 500 } );}
        } );
        await httpErr.connect();
        await expect( httpErr.openSubscriptionStream( req, () => {} ) ).rejects.toThrow( /500/ );

        // Wrong content-type
        const wrongCt = new StreamableHTTPTransport( ENDPOINT, {
            fetch : async () => {return new Response( '{}', { status : 200, headers : { 'content-type' : 'application/json' } } );}
        } );
        await wrongCt.connect();
        await expect( wrongCt.openSubscriptionStream( req, () => {} ) ).rejects.toThrow( /content-type/i );

        // Ended before ack
        const emptySse = new StreamableHTTPTransport( ENDPOINT, {
            fetch : async () => {return new Response( '', { status : 200, headers : { 'content-type' : 'text/event-stream' } } );}
        } );
        await emptySse.connect();
        await expect( emptySse.openSubscriptionStream( req, () => {} ) ).rejects.toThrow( /ended before acknowledgment/i );

        // JSON-RPC error ack
        const errorAck = new StreamableHTTPTransport( ENDPOINT, {
            fetch : async () =>
            {
                return new Response(
                    `data: ${JSON.stringify( { jsonrpc : '2.0', id : 1, error : { code : -32602, message : 'bad filter' } } )}\n\n`,
                    { status : 200, headers : { 'content-type' : 'text/event-stream' } }
                );
            }
        } );
        await errorAck.connect();
        await expect( errorAck.openSubscriptionStream( req, () => {} ) ).rejects.toThrow( /bad filter/i );

        // Missing subscriptionId
        const missingId = new StreamableHTTPTransport( ENDPOINT, {
            fetch : async () =>
            {
                return new Response(
                    `data: ${JSON.stringify( { jsonrpc : '2.0', id : 1, result : {} } )}\n\n`,
                    { status : 200, headers : { 'content-type' : 'text/event-stream' } }
                );
            }
        } );
        await missingId.connect();
        await expect( missingId.openSubscriptionStream( req, () => {} ) ).rejects.toThrow( /subscriptionId/i );

        // Notification before ack + buffered after ack
        const received: JSONRPCNotification[] = [];
        const preAck = new StreamableHTTPTransport( ENDPOINT, {
            fetch : async () =>
            {
                const pre = { jsonrpc : '2.0', method : 'notifications/tools/list_changed', params : { subscriptionId : 's1' } };
                const ack = { jsonrpc : '2.0', id : 1, result : { subscriptionId : 's1' } };
                const post = { jsonrpc : '2.0', method : 'notifications/prompts/list_changed', params : { subscriptionId : 's1' } };
                const payload = `data: ${JSON.stringify( pre )}\n\ndata: ${JSON.stringify( ack )}\n\ndata: ${JSON.stringify( post )}`;

                return new Response( payload, { status : 200, headers : { 'content-type' : 'text/event-stream' } } );
            }
        } );
        await preAck.connect();
        const streamHandle = await preAck.openSubscriptionStream( req, ( n ) => {received.push( n );} );
        await waitTick();

        expect( streamHandle.subscriptionId ).toBe( 's1' );
        expect( received.map( ( n ) => {return n.method;} ) ).toEqual( [
            'notifications/tools/list_changed',
            'notifications/prompts/list_changed'
        ] );
        streamHandle.close();

        // Fetch rejection path
        const netErr = new StreamableHTTPTransport( ENDPOINT, {
            fetch : async () => {throw new Error( 'network down' );}
        } );
        await netErr.connect();
        await expect( netErr.openSubscriptionStream( req, () => {} ) ).rejects.toThrow( /network down/ );
    } );
} );

describe( 'Elicitation validation and client handling', () =>
{
    it( 'validates form and url elicitation requests and blocks unsafe URLs', () =>
    {
        expect( validateElicitationRequest( {
            mode            : 'form',
            message         : 'Enter your name',
            requestedSchema : { type : 'object', properties : { name : { type : 'string' } } }
        } ) ).toEqual( {
            mode            : 'form',
            message         : 'Enter your name',
            requestedSchema : { type : 'object', properties : { name : { type : 'string' } } }
        } );

        expect( validateElicitationRequest( { mode : 'url', message : 'Sign in', url : 'https://auth.example/login' } ).url ).toBe( 'https://auth.example/login' );
        expect( validateElicitationRequest( { mode : 'url', message : 'Local dev', url : 'http://localhost:3000/auth' } ).url ).toBe( 'http://localhost:3000/auth' );
        expect( validateElicitationRequest( { mode : 'url', message : 'Loopback', url : 'http://127.0.0.1:8080/auth' } ).url ).toBe( 'http://127.0.0.1:8080/auth' );

        const created = createElicitationRequest( { mode : 'url', message : 'OAuth', url : 'https://auth.example/cb' } );
        expect( typeof created.elicitationId ).toBe( 'string' );

        const kept = createElicitationRequest( { mode : 'url', message : 'OAuth', url : 'https://auth.example/cb', elicitationId : 'fixed-id' } );
        expect( kept.elicitationId ).toBe( 'fixed-id' );

        // Invalid requests
        expect( () => {validateElicitationRequest( null );} ).toThrow();
        expect( () => {validateElicitationRequest( { mode : 'voice', message : 'hi' } );} ).toThrow();
        expect( () => {validateElicitationRequest( { mode : 'form', message : '   ' } );} ).toThrow();
        expect( () => {validateElicitationRequest( { mode : 'form', message : 'hi', elicitationId : '' } );} ).toThrow();
        expect( () => {validateElicitationRequest( { mode : 'form', message : 'hi', requestedSchema : [] } );} ).toThrow();
        expect( () => {validateElicitationRequest( { mode : 'url', message : 'hi' } );} ).toThrow();
        expect( () => {validateElicitationRequest( { mode : 'url', message : 'hi', url : 'not-a-url' } );} ).toThrow();
        expect( () => {validateElicitationRequest( { mode : 'url', message : 'hi', url : 'javascript:alert(1)' } );} ).toThrow();
        expect( () => {validateElicitationRequest( { mode : 'url', message : 'hi', url : 'data:text/html,hi' } );} ).toThrow();
        expect( () => {validateElicitationRequest( { mode : 'url', message : 'hi', url : 'http://evil.example/phish' } );} ).toThrow();
        expect( () => {validateElicitationRequest( { mode : 'url', message : 'hi', url : 'file:///etc/passwd' } );} ).toThrow();

        // Result validation
        expect( validateElicitationResult( { action : 'accept', content : { ok : true } } ) ).toEqual( { action : 'accept', content : { ok : true } } );
        expect( validateElicitationResult( { action : 'decline' } ) ).toEqual( { action : 'decline' } );
        expect( validateElicitationResult( { action : 'cancel' } ) ).toEqual( { action : 'cancel' } );
        expect( () => {validateElicitationResult( 'bad' );} ).toThrow();
        expect( () => {validateElicitationResult( { action : 'maybe' } );} ).toThrow();
        expect( () => {validateElicitationResult( { action : 'accept', content : [ 1 ] } );} ).toThrow();
    } );

    it( 'handles incoming elicitation/create requests and advertises capability', async () =>
    {
        const [ clientT, serverT ] = InMemoryTransport.createPair();
        const serverMessages: any[] = [];
        let pendingServerResolve: ( ( msg: any ) => void ) | undefined;

        await serverT.connect();
        serverT.onMessage( ( msg: any ) =>
        {
            serverMessages.push( msg );

            if( msg.method === 'initialize' )
            {
                void serverT.send( {
                    jsonrpc : '2.0',
                    id      : msg.id,
                    result  : { protocolVersion : '2025-11-25', capabilities : { tools : {} } }
                } );

                return;
            }

            if( 'result' in msg || 'error' in msg )
            {
                pendingServerResolve?.( msg );
                pendingServerResolve = undefined;
            }
        } );

        const client = new MCPClient( clientT );
        const unsub = client.onElicitation( async ( req ) =>
        {
            if( req.message === 'boom' )
            {
                throw new Error( 'handler crashed' );
            }

            return { action : 'accept', content : { confirmed : true, mode : req.mode } };
        } );

        await client.connect();

        const initMsg = serverMessages.find( ( m ) => {return m.method === 'initialize';} );
        expect( initMsg.params.capabilities.elicitation ).toEqual( { form : {}, url : {} } );

        const askServer = ( id: number, params: Record<string, unknown> ): Promise<any> =>
        {
            return new Promise( ( resolve ) =>
            {
                pendingServerResolve = resolve;
                void serverT.send( { jsonrpc : '2.0', id, method : 'elicitation/create', params } );
            } );
        };

        const validRes = await askServer( 10, { mode : 'form', message : 'Confirm deploy?' } );
        expect( validRes.result ).toEqual( { action : 'accept', content : { confirmed : true, mode : 'form' } } );

        const badUrlRes = await askServer( 11, { mode : 'url', message : 'Bad', url : 'javascript:alert(1)' } );
        expect( badUrlRes.error.code ).toBe( JSONRPC_INVALID_PARAMS );

        const crashRes = await askServer( 12, { mode : 'form', message : 'boom' } );
        expect( crashRes.error.code ).toBe( JSONRPC_INTERNAL_ERROR );
        expect( crashRes.error.message ).toContain( 'handler crashed' );

        unsub();
        const afterUnsub = await askServer( 13, { mode : 'form', message : 'Confirm?' } );
        expect( afterUnsub.error.code ).toBe( JSONRPC_METHOD_NOT_FOUND );

        await client.close();
    } );
} );

describe( 'Tasks lifecycle, input_required, cancel, and error paths', () =>
{
    it( 'formats tool results with text, JSON, content arrays, and structuredContent', () =>
    {
        expect( formatToolResult( 'hello' ) ).toEqual( { content : [ { type : 'text', text : 'hello' } ], isError : false } );
        expect( formatToolResult( { a : 1 } ) ).toEqual( { content : [ { type : 'text', text : '{"a":1}' } ], isError : false } );
        expect( formatToolResult( {
            content           : [ { type : 'text', text : 'ok' } ],
            structuredContent : { value : 42 }
        } ) ).toEqual( {
            content           : [ { type : 'text', text : 'ok' } ],
            structuredContent : { value : 42 },
            isError           : false
        } );
    } );

    it( 'runs full working -> input_required -> tasks/update -> completed flow with onElicitation bridge', async () =>
    {
        const server = new MCPServer();

        server.registerTaskTool(
            {
                name        : 'deploy',
                description : 'Deploy with approval',
                parameters  : { type : 'object', properties : { env : { type : 'string' } } }
            },
            async ( args, controller ) =>
            {
                controller.setStatus( 'working', 'Preparing release' );
                const answer = await controller.requestInput( {
                    mode            : 'form',
                    message         : `Approve deploy to ${String( args.env )}?`,
                    requestedSchema : { type : 'object', properties : { approved : { type : 'boolean' } } }
                } );

                if( answer.action !== 'accept' )
                {
                    return { status : 'aborted' };
                }

                return {
                    content           : [ { type : 'text', text : `deployed:${String( args.env )}` } ],
                    structuredContent : { approved : answer.content?.approved === true }
                };
            },
            { pollIntervalMs : 5 }
        );

        const { client } = await connectInMemory( server, { tasks : true } );
        expect( client.serverCapabilities?.tasks ).toEqual( {} );

        const tools = await client.listTools();
        expect( tools.map( ( t ) => {return t.name;} ) ).toContain( 'deploy' );

        const onElicitation = vi.fn( async () =>
        {
            return { action : 'accept' as const, content : { approved : true } };
        } );
        client.onElicitation( onElicitation );

        const handle = await client.callTool( 'deploy', { env : 'prod' } ) as unknown as MCPTaskHandle;
        expect( handle.resultType ).toBe( 'task' );
        expect( handle.status ).toBe( 'working' );
        expect( handle.pollIntervalMs ).toBe( 5 );

        const tasks = await client.listTasks();
        expect( tasks.some( ( t ) => {return t.taskId === handle.taskId;} ) ).toBe( true );

        const finalResult = await client.waitForTask( handle.taskId, { pollIntervalMs : 5 } );
        expect( onElicitation ).toHaveBeenCalledTimes( 1 );
        expect( finalResult ).toEqual( {
            content           : [ { type : 'text', text : 'deployed:prod' } ],
            structuredContent : { approved : true },
            isError           : false
        } );

        await client.close();
    } );

    it( 'supports stateless mode task execution, explicit onInputRequired, and URL elicitation', async () =>
    {
        const server = new MCPServer();

        server.registerTaskTool(
            {
                name        : 'oauth_sync',
                description : 'Sync after OAuth',
                parameters  : { type : 'object', properties : {} }
            },
            async ( _args, controller ) =>
            {
                const auth = await controller.requestInput( {
                    mode    : 'url',
                    message : 'Authenticate',
                    url     : 'https://auth.example/start'
                } );

                return `auth:${auth.action}`;
            },
            { pollIntervalMs : 5 }
        );

        const { client } = await connectInMemory( server, undefined, { mode : 'stateless' } );
        const handle = await client.callTool( 'oauth_sync', {} ) as unknown as MCPTaskHandle;
        expect( handle.resultType ).toBe( 'task' );

        const result = await client.waitForTask( handle.taskId, {
            pollIntervalMs  : 5,
            onInputRequired : async ( req ) =>
            {
                expect( req.mode ).toBe( 'url' );
                expect( req.elicitationId ).toBeTruthy();

                return { action : 'accept' };
            }
        } );

        expect( result.content[0].text ).toBe( 'auth:accept' );
        await client.close();
    } );

    it( 'supports cooperative tasks/cancel and idempotent cancellation', async () =>
    {
        const server = new MCPServer();
        let observedAbort = false;

        server.registerTaskTool(
            {
                name        : 'long_job',
                description : 'Long running job',
                parameters  : { type : 'object', properties : {} }
            },
            async ( _args, controller ) =>
            {
                controller.signal.addEventListener( 'abort', () =>
                {
                    observedAbort = true;
                } );

                await controller.requestInput( { mode : 'form', message : 'Waiting forever' } );

                return 'should-not-finish';
            }
        );

        const { client } = await connectInMemory( server );
        const handle = await client.callTool( 'long_job', {} ) as unknown as MCPTaskHandle;

        await waitTick();
        const cancelled = await client.cancelTask( handle.taskId, 'user cancelled' );
        expect( cancelled.status ).toBe( 'cancelled' );
        expect( cancelled.message ).toBe( 'user cancelled' );
        expect( observedAbort ).toBe( true );

        // Second cancel is idempotent
        const again = await client.cancelTask( handle.taskId, 'different reason' );
        expect( again.status ).toBe( 'cancelled' );

        await expect( client.waitForTask( handle.taskId ) ).rejects.toThrow( /user cancelled/i );
        await expect( client.getTaskResult( handle.taskId ) ).rejects.toThrow( /user cancelled/i );

        await client.close();
    } );

    it( 'executes task tool inline when client does not declare tasks capability', async () =>
    {
        const server = new MCPServer();

        server.registerTaskTool(
            {
                name        : 'quick_task',
                description : 'Simple task',
                parameters  : { type : 'object', properties : {} }
            },
            async () => {return 'inline-ok';}
        );

        server.registerTaskTool(
            {
                name        : 'needs_input_task',
                description : 'Needs input',
                parameters  : { type : 'object', properties : {} }
            },
            async ( _args, controller ) =>
            {
                return await controller.requestInput( { mode : 'form', message : 'Ask' } );
            }
        );

        const { client } = await connectInMemory( server, { tasks : false } );

        const ok = await client.callTool( 'quick_task', {} );
        expect( ok.content[0].text ).toBe( 'inline-ok' );

        const err = await client.callTool( 'needs_input_task', {} );
        expect( err.isError ).toBe( true );
        expect( err.content[0].text ).toMatch( /tasks capability/i );

        await client.close();
    } );

    it( 'handles task failures, missing handlers, polling aborts, and invalid RPC params', async () =>
    {
        const manager = new MCPTaskManager();
        expect( () => {manager.start( 'nope', {} );} ).toThrow( /not found/i );
        expect( manager.get( 'missing' ) ).toBeUndefined();
        expect( manager.result( 'missing' ) ).toBeUndefined();
        expect( manager.update( 'missing', { action : 'accept' } ) ).toBeUndefined();
        expect( manager.cancel( 'missing' ) ).toBeUndefined();

        const server = new MCPServer();
        server.registerTaskTool(
            { name : 'fail_task', description : 'Fails', parameters : { type : 'object', properties : {} } },
            async () => {throw new Error( 'kaboom' );}
        );
        server.registerTaskTool(
            { name : 'prompt_task', description : 'Prompts', parameters : { type : 'object', properties : {} } },
            async ( _args, controller ) =>
            {
                return await controller.requestInput( {
                    mode          : 'url',
                    message       : 'Auth',
                    url           : 'https://auth.example/x',
                    elicitationId : 'req-1'
                } );
            }
        );
        server.registerTaskTool(
            { name : 'slow_task', description : 'Slow', parameters : { type : 'object', properties : {} } },
            async () =>
            {
                await waitTick( 200 );

                return 'done';
            }
        );

        const { client } = await connectInMemory( server );

        // Failed task
        const failHandle = await client.callTool( 'fail_task', {} ) as unknown as MCPTaskHandle;
        await expect( client.waitForTask( failHandle.taskId, { pollIntervalMs : 5 } ) ).rejects.toThrow( /kaboom/ );
        await expect( client.getTaskResult( failHandle.taskId ) ).rejects.toThrow( /kaboom/ );

        // No handler for input_required
        const promptHandle = await client.callTool( 'prompt_task', {} ) as unknown as MCPTaskHandle;
        await expect( client.waitForTask( promptHandle.taskId, { pollIntervalMs : 5 } ) ).rejects.toThrow( /onInputRequired or onElicitation/i );

        // Wrong elicitationId on update
        const badUpdate = await server.handleMessage( {
            jsonrpc : '2.0',
            id      : 20,
            method  : 'tasks/update',
            params  : { taskId : promptHandle.taskId, elicitationId : 'wrong', result : { action : 'accept' } }
        } );
        expect( badUpdate?.error?.code ).toBe( JSONRPC_INVALID_PARAMS );

        // Valid update resolves prompt_task
        const okUpdate = await client.updateTask( promptHandle.taskId, { elicitationId : 'req-1', result : { action : 'decline' } } );
        expect( okUpdate.status ).toBe( 'working' );

        // Update on completed task fails
        await waitTick();
        await expect( client.updateTask( promptHandle.taskId, { action : 'accept' } ) ).rejects.toThrow( /not awaiting input/i );

        // Not completed yet & aborted poll
        const slowHandle = await client.callTool( 'slow_task', {} ) as unknown as MCPTaskHandle;
        await expect( client.getTaskResult( slowHandle.taskId ) ).rejects.toThrow( /not completed/i );

        const ac = new AbortController();
        setTimeout( () => {ac.abort();}, 15 );
        await expect( client.waitForTask( slowHandle.taskId, { pollIntervalMs : 100, signal : ac.signal } ) ).rejects.toThrow( /aborted/i );

        // Already-aborted poll
        await expect( client.waitForTask( slowHandle.taskId, { signal : ac.signal } ) ).rejects.toThrow( /aborted/i );

        // Invalid RPC params across all task endpoints
        for( const method of [ 'tasks/get', 'tasks/result', 'tasks/update', 'tasks/cancel' ] )
        {
            const missingParam = await server.handleMessage( { jsonrpc : '2.0', id : 30, method, params : {} } );
            expect( missingParam?.error?.code ).toBe( JSONRPC_INVALID_PARAMS );

            const unknownId = await server.handleMessage( { jsonrpc : '2.0', id : 31, method, params : { taskId : 'no-such-task' } } );
            expect( unknownId?.error?.code ).toBe( JSONRPC_INVALID_PARAMS );
        }

        await client.close();
    } );
} );
