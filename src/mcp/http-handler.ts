import { AIError } from '../core/error.js';
import type { ExecutionContext } from '../agent/context.js';
import { formatBearerChallenge } from './auth.js';
import { 
    JSONRPC_INTERNAL_ERROR, 
    JSONRPC_INVALID_PARAMS,
    JSONRPC_INVALID_REQUEST, 
    JSONRPC_PARSE_ERROR,
    MCP_META_KEYS,
    MCP_SERVER_NOT_INITIALIZED,
    isStatelessProtocolVersion,
    isSupportedProtocolVersion 
} from './protocol.js';
import type { MCPServer, MCPServerConnection } from './server.js';
import { parseSubscriptionFilter } from './subscriptions.js';
import type { JSONRPCMessage, JSONRPCRequest, JSONRPCResponse } from './types.js';

/** Outcome of `authenticate`. Anything that is not `{ ok: true }` is treated as a denial (fail closed). */
export type MCPHttpAuthResult =
    | { ok: true, context?: ExecutionContext }
    | { ok: false, error?: string, errorDescription?: string, scope?: string };

export interface MCPHttpHandlerOptions
{
    /** Issue `Mcp-Session-Id` on `initialize` and require it afterwards (default false: stateless). */
    sessions?             : boolean
    /**
     * Origins allowed to call the endpoint (DNS-rebinding guard). Default: only same-origin requests (an `Origin`
     * header, when present, must equal the request URL's origin). Requests without `Origin` are always allowed.
     * `'*'` allows any origin; use it only behind other protections.
     */
    allowedOrigins?       : string[]
    /** Runs before the body is read. Return `{ ok: false }` for a `401` with `WWW-Authenticate: Bearer`. */
    authenticate?         : ( req: Request ) => Promise<MCPHttpAuthResult>
    /** Advertised as `resource_metadata` in the `WWW-Authenticate` challenge (RFC 9728). */
    resourceMetadataUrl?  : string
    /** Request body cap in bytes (default 4 MiB); larger bodies get `413`. */
    maxBodyBytes?         : number
    /** Idle lifetime of a session (default 30 minutes). */
    sessionTtlMs?         : number
    /** Maximum concurrent sessions (default 1000); beyond that `initialize` gets `503`. */
    maxSessions?          : number
    /** Session id factory (default `crypto.randomUUID`). */
    generateSessionId?    : () => string
    /** Receives unexpected failures (an `authenticate` that throws, an internal error) alongside the `500` response. */
    onError?              : ( error: Error ) => void
}

interface Session
{
    connection : MCPServerConnection
    lastSeen   : number
}

function rpcErrorResponse( status: number, code: number, message: string, headers: Record<string, string> = {} ): Response
{
    const body: JSONRPCResponse = { jsonrpc : '2.0', id : null as unknown as number, error : { code, message } };

    return new Response( JSON.stringify( body ), { status, headers : { 'content-type' : 'application/json', ...headers } } );
}

async function readBody( req: Request, maxBytes: number ): Promise<string | undefined>
{
    const declared = Number( req.headers.get( 'content-length' ) );

    if( Number.isFinite( declared ) && declared > maxBytes )
    {
        await req.body?.cancel().catch( () => {} );

        return undefined;
    }

    if( !req.body )
    {
        return '';
    }

    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    while( true )
    {
        const { done, value } = await reader.read();

        if( done )
        {
            break;
        }

        total += value.byteLength;

        if( total > maxBytes )
        {
            await reader.cancel().catch( () => {} );

            return undefined;
        }

        chunks.push( value );
    }

    const merged = new Uint8Array( total );
    let offset = 0;

    for( const chunk of chunks )
    {
        merged.set( chunk, offset );
        offset += chunk.byteLength;
    }

    return new TextDecoder().decode( merged );
}

function isValidMessage( value: unknown ): value is JSONRPCMessage
{
    if( !value || typeof value !== 'object' || Array.isArray( value ) )
    {
        return false;
    }

    const message = value as Record<string, unknown>;

    if( message.jsonrpc !== '2.0' )
    {
        return false;
    }

    if( typeof message.method === 'string' )
    {
        return message.id === undefined || typeof message.id === 'string' || typeof message.id === 'number';
    }

    return ( 'result' in message || 'error' in message ) && ( typeof message.id === 'string' || typeof message.id === 'number' );
}

function isStatelessMessage( message: JSONRPCMessage ): boolean
{
    if( !( 'method' in message ) )
    {
        return false;
    }

    if( message.method === 'server/discover' )
    {
        return true;
    }

    const meta = message.params?._meta as Record<string, unknown> | undefined;

    return isStatelessProtocolVersion( meta?.[MCP_META_KEYS.PROTOCOL_VERSION] );
}

/**
 * Mounts an `MCPServer` as a Streamable HTTP endpoint: a web-standard `( Request ) => Promise<Response>`
 * usable from Node 20+ (via an adapter), Bun, Deno and edge runtimes.
 *
 * POST handles single or batched JSON-RPC (JSON response, or `202` when nothing needs an answer);
 * GET is `405` (no server-initiated stream); DELETE ends a session when `sessions` is on.
 * Origin and authentication checks run before the body is read.
 */
export function createMCPHttpHandler( server: MCPServer, options: MCPHttpHandlerOptions = {} ): ( req: Request ) => Promise<Response>
{
    const sessionsEnabled = options.sessions === true;
    const maxBodyBytes = options.maxBodyBytes ?? 4 * 1024 * 1024;
    const sessionTtlMs = options.sessionTtlMs ?? 30 * 60 * 1000;
    const maxSessions = options.maxSessions ?? 1000;
    const generateSessionId = options.generateSessionId ?? ( () => {return crypto.randomUUID();} );
    const sessions = new Map<string, Session>();

    for( const [ name, value ] of [ [ 'maxBodyBytes', maxBodyBytes ], [ 'sessionTtlMs', sessionTtlMs ], [ 'maxSessions', maxSessions ] ] as const )
    {
        if( !Number.isFinite( value ) || value <= 0 )
        {
            throw new AIError( `createMCPHttpHandler ${name} must be a positive number, got ${String( value )}`, 'INVALID_INPUT' );
        }
    }

    const reportError = ( error: unknown ): void => 
    {
        options.onError?.( error instanceof Error ? error : new AIError( String( error ), 'MCP_SERVER_ERROR' ) );
    };

    const purgeExpired = (): void => 
    {
        const now = Date.now();

        for( const [ id, session ] of sessions )
        {
            if( now - session.lastSeen > sessionTtlMs )
            {
                sessions.delete( id );
            }
        }
    };

    const originAllowed = ( req: Request ): boolean => 
    {
        const origin = req.headers.get( 'origin' );

        if( origin === null )
        {
            return true;
        }

        if( options.allowedOrigins )
        {
            return options.allowedOrigins.includes( '*' ) || options.allowedOrigins.includes( origin );
        }

        try
        {
            return origin === new URL( req.url ).origin;
        }
        catch
        {
            return false;
        }
    };

    const lookupSession = ( req: Request ): Session | Response => 
    {
        const id = req.headers.get( 'mcp-session-id' );

        if( !id )
        {
            return rpcErrorResponse( 400, JSONRPC_INVALID_REQUEST, 'Missing Mcp-Session-Id header' );
        }

        const session = sessions.get( id );

        if( !session )
        {
            return rpcErrorResponse( 404, JSONRPC_INVALID_REQUEST, 'Unknown or expired session' );
        }

        return session;
    };

    const handlePost = async ( req: Request, context?: ExecutionContext ): Promise<Response> => 
    {
        const text = await readBody( req, maxBodyBytes );

        if( text === undefined )
        {
            return rpcErrorResponse( 413, JSONRPC_INVALID_REQUEST, `Request body exceeds ${maxBodyBytes} bytes` );
        }

        let parsed: unknown;

        try
        {
            parsed = JSON.parse( text );
        }
        catch
        {
            return rpcErrorResponse( 400, JSONRPC_PARSE_ERROR, 'Parse error' );
        }

        const batched = Array.isArray( parsed );
        const items: unknown[] = Array.isArray( parsed ) ? parsed : [ parsed ];

        if( items.length === 0 || !items.every( isValidMessage ) )
        {
            return rpcErrorResponse( 400, JSONRPC_INVALID_REQUEST, 'Invalid JSON-RPC message' );
        }

        const messages = items as JSONRPCMessage[];
        const isInitialize = messages.some( ( m ) => {return 'method' in m && m.method === 'initialize';} );

        if( isInitialize && messages.length > 1 )
        {
            return rpcErrorResponse( 400, JSONRPC_INVALID_REQUEST, 'initialize must not be batched' );
        }

        const headerVersion = req.headers.get( 'mcp-protocol-version' );

        if( !isInitialize && headerVersion !== null && !isSupportedProtocolVersion( headerVersion ) )
        {
            return rpcErrorResponse( 400, JSONRPC_INVALID_REQUEST, `Unsupported MCP-Protocol-Version '${String( headerVersion ).slice( 0, 40 )}'` );
        }

        const isStateless = isStatelessProtocolVersion( headerVersion )
            || ( messages.length > 0 && messages.every( isStatelessMessage ) );

        let connection: MCPServerConnection | undefined;

        if( sessionsEnabled )
        {
            purgeExpired();

            if( isInitialize )
            {
                if( sessions.size >= maxSessions )
                {
                    return rpcErrorResponse( 503, JSONRPC_INTERNAL_ERROR, 'Too many active sessions' );
                }

                connection = server.createConnection();
            }
            else if( !isStateless )
            {
                const session = lookupSession( req );

                if( session instanceof Response )
                {
                    return session;
                }

                session.lastSeen = Date.now();
                connection = session.connection;
            }
        }

        const accept = ( req.headers.get( 'accept' ) ?? '' ).toLowerCase();
        const single = !batched && messages.length === 1 ? messages[0] : undefined;

        if(
            single &&
            'method' in single &&
            single.method === 'subscriptions/listen' &&
            'id' in single &&
            single.id !== undefined &&
            accept.includes( 'text/event-stream' )
        )
        {
            if( connection && !connection.initialized && !isStateless )
            {
                return new Response(
                    JSON.stringify( {
                        jsonrpc : '2.0',
                        id      : single.id,
                        error   : { code : MCP_SERVER_NOT_INITIALIZED, message : "Received 'subscriptions/listen' before initialize" }
                    } ),
                    { status : 200, headers : { 'content-type' : 'application/json' } }
                );
            }

            const subReq = single as JSONRPCRequest;
            const parsedFilter = parseSubscriptionFilter( subReq.params );

            if( !parsedFilter.ok )
            {
                return new Response(
                    JSON.stringify( {
                        jsonrpc : '2.0',
                        id      : subReq.id,
                        error   : { code : JSONRPC_INVALID_PARAMS, message : parsedFilter.message }
                    } ),
                    { status : 200, headers : { 'content-type' : 'application/json' } }
                );
            }

            const encoder = new TextEncoder();
            let cleanup = (): void => {};

            const stream = new ReadableStream<Uint8Array>( {
                start : ( controller ) =>
                {
                    let closed = false;
                    let unsubscribe = (): void => {};

                    cleanup = (): void =>
                    {
                        if( closed ){return;}

                        closed = true;
                        unsubscribe();
                        req.signal.removeEventListener( 'abort', cleanup );

                        try
                        {
                            controller.close();
                        }
                        catch
                        {
                            // Stream already closed or cancelled.
                        }
                    };

                    const sendEvent = ( payload: JSONRPCMessage ): void =>
                    {
                        if( closed ){return;}

                        try
                        {
                            controller.enqueue( encoder.encode( `event: message\ndata: ${JSON.stringify( payload )}\n\n` ) );
                        }
                        catch
                        {
                            cleanup();
                        }
                    };

                    const sub = server.subscribe( parsedFilter.filter, sendEvent );
                    unsubscribe = sub.unsubscribe;

                    sendEvent( {
                        jsonrpc : '2.0',
                        id      : subReq.id,
                        result  : { subscriptionId : sub.subscriptionId }
                    } );

                    if( req.signal.aborted )
                    {
                        cleanup();
                    }
                    else
                    {
                        req.signal.addEventListener( 'abort', cleanup, { once : true } );
                    }
                },
                cancel : () =>
                {
                    cleanup();
                }
            } );

            return new Response( stream, {
                status  : 200,
                headers : {
                    'content-type'  : 'text/event-stream',
                    'cache-control' : 'no-cache'
                }
            } );
        }

        const responses = ( await Promise.all( messages.map( ( m ) => {return server.handleMessage( m, context, connection );} ) ) )
            .filter( ( r ): r is JSONRPCResponse => {return r !== null;} );

        const headers: Record<string, string> = { 'content-type' : 'application/json' };

        if( sessionsEnabled && isInitialize && connection && responses[0] && !responses[0].error )
        {
            const id = generateSessionId();
            sessions.set( id, { connection, lastSeen : Date.now() } );
            headers['mcp-session-id'] = id;
        }

        if( responses.length === 0 )
        {
            return new Response( null, { status : 202 } );
        }

        return new Response( JSON.stringify( batched ? responses : responses[0] ), { status : 200, headers } );
    };

    return async ( req: Request ): Promise<Response> => 
    {
        if( !originAllowed( req ) )
        {
            return rpcErrorResponse( 403, JSONRPC_INVALID_REQUEST, 'Origin not allowed' );
        }

        let context: ExecutionContext | undefined;

        if( options.authenticate )
        {
            let result: MCPHttpAuthResult;

            try
            {
                result = await options.authenticate( req );
            }
            catch( error: unknown )
            {
                reportError( error );

                return rpcErrorResponse( 500, JSONRPC_INTERNAL_ERROR, 'Authentication failed unexpectedly' );
            }

            if( !result || result.ok !== true )
            {
                const denied = result && result.ok === false ? result : { ok : false as const };

                return rpcErrorResponse( 401, JSONRPC_INVALID_REQUEST, 'Unauthorized', { 
                    'www-authenticate' : formatBearerChallenge( { 
                        resourceMetadata : options.resourceMetadataUrl, 
                        error            : denied.error, 
                        errorDescription : denied.errorDescription, 
                        scope            : denied.scope 
                    } ) 
                } );
            }

            context = result.context;
        }

        try
        {
            switch ( req.method )
            {
                case 'POST':
                    return await handlePost( req, context );

                case 'DELETE':
                {
                    if( !sessionsEnabled )
                    {
                        return rpcErrorResponse( 405, JSONRPC_INVALID_REQUEST, 'Method not allowed', { allow : 'POST' } );
                    }

                    purgeExpired();
                    const session = lookupSession( req );

                    if( session instanceof Response )
                    {
                        return session;
                    }

                    sessions.delete( req.headers.get( 'mcp-session-id' )! );

                    return new Response( null, { status : 204 } );
                }

                default:
                    return rpcErrorResponse( 405, JSONRPC_INVALID_REQUEST, 'Method not allowed', { allow : sessionsEnabled ? 'POST, DELETE' : 'POST' } );
            }
        }
        catch( error: unknown )
        {
            reportError( error );

            return rpcErrorResponse( 500, JSONRPC_INTERNAL_ERROR, 'Internal server error' );
        }
    };
}
