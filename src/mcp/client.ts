import { spawn, type ChildProcess } from 'node:child_process';
import type { ToolDefinition } from '../core/types.js';
import { AIError } from '../core/error.js';
import { createNDJSONDecoder } from '../core/ndjson.js';
import type { 
    JSONRPCMessage, 
    JSONRPCNotification,
    JSONRPCRequest, 
    JSONRPCResponse, 
    MCPCapabilityName,
    MCPClientCapabilities,
    MCPElicitationRequest,
    MCPElicitationResult,
    MCPGetPromptResult,
    MCPImplementationInfo,
    MCPPrompt,
    MCPResource,
    MCPResourceContents,
    MCPResourceTemplate,
    MCPServerCapabilities,
    MCPSubscriptionFilter,
    MCPTask,
    MCPTool, 
    MCPToolResult, 
    MCPTransport 
} from './types.js';
import {
    JSONRPC_INTERNAL_ERROR,
    JSONRPC_INVALID_PARAMS,
    JSONRPC_METHOD_NOT_FOUND,
    LEGACY_LATEST_PROTOCOL_VERSION,
    MCP_META_KEYS,
    MCP_SERVER_NOT_INITIALIZED,
    STATELESS_PROTOCOL_VERSION,
    SUPPORTED_PROTOCOL_VERSIONS,
    isSupportedProtocolVersion
} from './protocol.js';
import { validateElicitationRequest, validateElicitationResult } from './elicitation.js';
import type { MCPSubscriptionStreamHandle } from './http-transport.js';
import { validateResourceContents } from './resource-content.js';
import type { ExecutionContext } from '../agent/context.js';
import type { SpendTracker } from '../spend/tracker.js';
import type { CategorySpendInput } from '../spend/types.js';
import type { Span } from '../trace/types.js';
import { SpanImpl } from '../trace/span.js';



export class InMemoryTransport implements MCPTransport
{
    #peer?: InMemoryTransport;
    #handler?: ( message: JSONRPCMessage ) => void;
    #closeHandler?: () => void;
    readonly #queue: JSONRPCMessage[] = [];
    #connected = false;

    public setPeer( peer: InMemoryTransport ): void
    {
        this.#peer = peer;
    }

    public async connect(): Promise<void>
    {
        this.#connected = true;

        while( this.#queue.length > 0 && this.#handler )
        {
            const msg = this.#queue.shift()!;
            this.#handler( msg );
        }
    }

    public async send( message: JSONRPCMessage ): Promise<void>
    {
        if( !this.#connected || !this.#peer )
        {
            throw new AIError( 'InMemoryTransport is not connected to a peer', 'MCP_TRANSPORT_ERROR' );
        }

        this.#peer.receive( structuredClone( message ) );
    }

    public receive( message: JSONRPCMessage ): void
    {
        if( this.#handler && this.#connected )
        {
            this.#handler( message );
        }
        else
        {
            this.#queue.push( message );
        }
    }

    public async close(): Promise<void>
    {
        if( !this.#connected )
        {
            return;
        }

        this.#connected = false;
        this.#queue.length = 0;
        this.#closeHandler?.();
    }

    /** Simulate peer/transport death without going through close() (R58 tests). */
    public simulateDeath(): void
    {
        if( !this.#connected )
        {
            return;
        }

        this.#connected = false;
        this.#queue.length = 0;
        this.#closeHandler?.();
    }

    public onMessage( handler: ( message: JSONRPCMessage ) => void ): void
    {
        this.#handler = handler;

        if( this.#connected )
        {
            while( this.#queue.length > 0 )
            {
                const msg = this.#queue.shift()!;
                handler( msg );
            }
        }
    }

    public onClose( handler: () => void ): void
    {
        this.#closeHandler = handler;
    }

    public static createPair(): [ InMemoryTransport, InMemoryTransport ]
    {
        const a = new InMemoryTransport();
        const b = new InMemoryTransport();
        a.setPeer( b );
        b.setPeer( a );

        return [ a, b ];
    }
}

export class StdioTransport implements MCPTransport
{
    readonly #command: string;
    readonly #args: string[];
    readonly #env?: Record<string, string>;
    #process?: ChildProcess;
    #handler?: ( message: JSONRPCMessage ) => void;
    #closeHandler?: () => void;
    readonly #textDecoder = new TextDecoder();
    readonly #ndjson = createNDJSONDecoder();

    constructor( command: string, args: string[] = [], env?: Record<string, string> )
    {
        this.#command = command;
        this.#args = args;
        this.#env = env;
    }

    #dispatchLines( lines: string[] ): void
    {
        for( const trimmed of lines )
        {
            try
            {
                const parsed = JSON.parse( trimmed ) as JSONRPCMessage;

                if( this.#handler )
                {
                    this.#handler( parsed );
                }
            }
            catch
            {
                // Ignore non-JSON output
            }
        }
    }

    public async connect(): Promise<void>
    {
        this.#process = spawn( this.#command, this.#args, 
            {
                env   : { ...process.env, ...this.#env },
                stdio : [ 'pipe', 'pipe', 'inherit' ]
            } );

        this.#process.stdout?.on( 'data', ( chunk: Buffer ) => 
        {
            this.#dispatchLines( this.#ndjson.push( this.#textDecoder.decode( chunk, { stream : true } ) ) );
        } );

        this.#process.stdout?.on( 'end', () => 
        {
            const tail = this.#textDecoder.decode();

            if( tail )
            {
                this.#dispatchLines( this.#ndjson.push( tail ) );
            }

            this.#dispatchLines( this.#ndjson.flush() );
        } );

        this.#process.on( 'exit', () => 
        {
            this.#process = undefined;
            this.#closeHandler?.();
        } );
    }

    public async send( message: JSONRPCMessage ): Promise<void>
    {
        if( !this.#process || !this.#process.stdin )
        {
            throw new AIError( 'StdioTransport process is not running', 'MCP_TRANSPORT_ERROR' );
        }

        const data = JSON.stringify( message ) + '\n';
        this.#process.stdin.write( data );
    }

    public async close(): Promise<void>
    {
        if( this.#process )
        {
            const proc = this.#process;
            this.#process = undefined;
            proc.removeAllListeners( 'exit' );
            proc.kill();
            this.#closeHandler?.();
        }
    }

    public onMessage( handler: ( message: JSONRPCMessage ) => void ): void
    {
        this.#handler = handler;
    }

    public onClose( handler: () => void ): void
    {
        this.#closeHandler = handler;
    }
}

export { SSETransport, type SSETransportOptions } from './sse-transport.js';

export interface MCPClientOptions
{
    tracker?    : SpendTracker
    /** Per-request timeout in ms (default 60_000). */
    timeoutMs?  : number
    /** Maximum pages followed for any paginated list call; a longer listing throws `MCP_PAGINATION_LIMIT` (default 100). */
    maxPages?   : number
    /**
     * Receives failures that have no request to reject: notification handler errors, failed replies to
     * server-initiated requests, and out-of-band transport errors. Without it they are rethrown asynchronously.
     */
    onError?    : ( error: Error ) => void
    /** Explicitly enable or disable advertising the `tasks` client capability. */
    tasks?      : boolean
}

export type MCPElicitationHandler = ( request: MCPElicitationRequest ) => Promise<MCPElicitationResult> | MCPElicitationResult;

export interface MCPSubscriptionHandle
{
    subscriptionId : string
    close()        : void
}

export interface MCPWaitForTaskOptions
{
    pollIntervalMs?  : number
    onInputRequired? : ( request: MCPElicitationRequest, task: MCPTask ) => Promise<MCPElicitationResult> | MCPElicitationResult
    signal?          : AbortSignal
}

const CLIENT_INFO: MCPImplementationInfo = { name : '@webergency-utils/ai', version : '0.1.0' };

export type MCPProtocolMode = 'stateful' | 'stateless' | 'auto';

export interface MCPConnectOptions
{
    /** When `false`, methods are sent even if the server did not advertise the matching capability (default `true`). */
    strictCapabilities? : boolean
    /** Protocol handshake mode (default `'stateful'`). */
    mode?               : MCPProtocolMode
}

export interface MCPRequestOptions
{
    signal?    : AbortSignal
    timeoutMs? : number
}

export interface MCPCallOptions
{
    context?   : ExecutionContext
    signal?    : AbortSignal
    timeoutMs? : number
}

export class MCPClient
{
    readonly #transport       : MCPTransport;
    readonly #tracker?        : SpendTracker;
    readonly #timeoutMs       : number;
    readonly #pendingRequests = new Map<string | number, {
        resolve: ( res: JSONRPCResponse ) => void
        reject: ( err: Error ) => void
        method: string
        timer?: ReturnType<typeof setTimeout>
    }>();
    readonly #maxPages        : number;
    readonly #onError?        : ( error: Error ) => void;
    readonly #tasksOption?    : boolean;
    readonly #notificationHandlers = new Set<( notification: JSONRPCNotification ) => void>();
    #elicitationHandler?      : MCPElicitationHandler;
    #requestIdCounter = 1;
    #closed = false;
    #strictCapabilities = true;
    #stateless = false;
    #negotiatedVersion?: string;
    #serverCapabilities?: MCPServerCapabilities;
    #serverInfo?: MCPImplementationInfo;
    #instructions?: string;

    constructor( transport: MCPTransport, options: MCPClientOptions = {} )
    {
        this.#transport = transport;
        this.#tracker = options.tracker;
        this.#timeoutMs = options.timeoutMs ?? 60_000;
        this.#maxPages = options.maxPages ?? 100;
        this.#onError = options.onError;
        this.#tasksOption = options.tasks;

        if( !Number.isInteger( this.#maxPages ) || this.#maxPages < 1 )
        {
            throw new AIError( `MCPClient maxPages must be a positive integer, got ${String( options.maxPages )}`, 'INVALID_INPUT' );
        }

        this.#transport.onMessage( ( msg ) => 
        {
            this.handleIncoming( msg );
        } );

        this.#transport.onClose?.( ( error ) => 
        {
            this.#rejectAllPending( error ?? new AIError( 'MCP transport closed', 'MCP_TRANSPORT_CLOSED' ) );
        } );

        this.#transport.onError?.( ( error ) => 
        {
            this.#reportError( error );
        } );
    }

    /** Protocol revision agreed during `connect()`; undefined until connected. */
    public get negotiatedVersion(): string | undefined
    {
        return this.#negotiatedVersion;
    }

    public get serverCapabilities(): MCPServerCapabilities | undefined
    {
        return this.#serverCapabilities;
    }

    public get serverInfo(): MCPImplementationInfo | undefined
    {
        return this.#serverInfo;
    }

    public get instructions(): string | undefined
    {
        return this.#instructions;
    }

    /** Registers a listener for server notifications; returns an unsubscribe function. */
    public onNotification( handler: ( notification: JSONRPCNotification ) => void ): () => void
    {
        this.#notificationHandlers.add( handler );

        return () => 
        {
            this.#notificationHandlers.delete( handler );
        };
    }

    /** Registers a handler for server-initiated `elicitation/create` requests and advertises `elicitation` capability. */
    public onElicitation( handler: MCPElicitationHandler ): () => void
    {
        this.#elicitationHandler = handler;

        return () =>
        {
            if( this.#elicitationHandler === handler )
            {
                this.#elicitationHandler = undefined;
            }
        };
    }

    #clientCapabilities(): MCPClientCapabilities
    {
        const capabilities: MCPClientCapabilities = {};

        if( this.#elicitationHandler )
        {
            capabilities.elicitation = { form : {}, url : {} };
        }

        if( this.#tasksOption === true || ( this.#tasksOption !== false && Boolean( this.#serverCapabilities?.tasks ) ) )
        {
            capabilities.tasks = {};
        }

        return capabilities;
    }

    /**
     * Opens an event subscription via `subscriptions/listen`. Uses SSE POST streaming when the transport
     * implements `openSubscriptionStream` (e.g. `StreamableHTTPTransport`), otherwise uses RPC + notification filtering.
     */
    public async listenSubscriptions(
        filter: MCPSubscriptionFilter,
        handler: ( notification: JSONRPCNotification ) => void,
        options: MCPRequestOptions = {}
    ): Promise<MCPSubscriptionHandle>
    {
        this.#assertConnected( 'subscriptions/listen' );

        const streamTransport = this.#transport as MCPTransport & {
            openSubscriptionStream? : (
                request: JSONRPCRequest,
                onNotification: ( notification: JSONRPCNotification ) => void,
                signal?: AbortSignal
            ) => Promise<MCPSubscriptionStreamHandle>
        };

        if( typeof streamTransport.openSubscriptionStream === 'function' )
        {
            const id = this.#requestIdCounter++;
            const params = this.#withStatelessMeta( { ...filter } );
            const req: JSONRPCRequest =
                {
                    jsonrpc : '2.0',
                    id,
                    method  : 'subscriptions/listen',
                    params
                };

            const stream = await streamTransport.openSubscriptionStream( req, handler, options.signal );

            return {
                subscriptionId : stream.subscriptionId,
                close          : () =>
                {
                    stream.close();
                }
            };
        }

        const res = await this.request( 'subscriptions/listen', { ...filter }, options );
        const result = this.#unwrap( 'subscriptions/listen', res );
        const subscriptionId = result.subscriptionId;

        if( typeof subscriptionId !== 'string' || subscriptionId.length === 0 )
        {
            throw new AIError( 'MCP subscriptions/listen response is missing a string subscriptionId', 'MCP_PROTOCOL_ERROR', { result } );
        }

        const unsub = this.onNotification( ( notification ) =>
        {
            if( notification.params?.subscriptionId === subscriptionId )
            {
                handler( notification );
            }
        } );

        let closed = false;

        return {
            subscriptionId,
            close : () =>
            {
                if( closed ){return;}

                closed = true;
                unsub();

                if( !this.#closed )
                {
                    void this.request( 'subscriptions/unsubscribe', { subscriptionId } ).catch( () => {} );
                }
            }
        };
    }

    public async getTask( taskId: string, options?: MCPRequestOptions ): Promise<MCPTask>
    {
        this.#assertConnected( 'tasks/get' );

        const res = await this.request( 'tasks/get', { taskId }, options );

        return this.#unwrap( 'tasks/get', res ) as unknown as MCPTask;
    }

    public async getTaskResult( taskId: string, options?: MCPRequestOptions ): Promise<MCPToolResult>
    {
        this.#assertConnected( 'tasks/result' );

        const res = await this.request( 'tasks/result', { taskId }, options );

        return this.#unwrap( 'tasks/result', res ) as unknown as MCPToolResult;
    }

    public async updateTask(
        taskId: string,
        input: MCPElicitationResult | { elicitationId?: string, result: MCPElicitationResult },
        options?: MCPRequestOptions
    ): Promise<MCPTask>
    {
        this.#assertConnected( 'tasks/update' );

        const params: Record<string, unknown> = 'result' in input
            ? { taskId, elicitationId : input.elicitationId, result : input.result }
            : { taskId, result : input };

        const res = await this.request( 'tasks/update', params, options );

        return this.#unwrap( 'tasks/update', res ) as unknown as MCPTask;
    }

    public async cancelTask( taskId: string, reason?: string, options?: MCPRequestOptions ): Promise<MCPTask>
    {
        this.#assertConnected( 'tasks/cancel' );

        const params: Record<string, unknown> = reason !== undefined ? { taskId, reason } : { taskId };
        const res = await this.request( 'tasks/cancel', params, options );

        return this.#unwrap( 'tasks/cancel', res ) as unknown as MCPTask;
    }

    public async listTasks( options?: MCPRequestOptions ): Promise<MCPTask[]>
    {
        this.#assertConnected( 'tasks/list' );

        const res = await this.request( 'tasks/list', {}, options );
        const result = this.#unwrap( 'tasks/list', res );

        if( !Array.isArray( result.tasks ) )
        {
            throw new AIError( 'MCP tasks/list result is missing a tasks array', 'MCP_PROTOCOL_ERROR' );
        }

        return result.tasks as MCPTask[];
    }

    /**
     * Polls a running task until it reaches a terminal state. Automatically fulfills `input_required`
     * prompts via `options.onInputRequired` or the client's registered `onElicitation` handler.
     */
    public async waitForTask( taskId: string, options: MCPWaitForTaskOptions = {} ): Promise<MCPToolResult>
    {
        this.#assertConnected( 'tasks/get' );

        while( true )
        {
            if( options.signal?.aborted )
            {
                throw new AIError( `Task '${taskId}' polling aborted`, 'MCP_REQUEST_ABORTED', { taskId } );
            }

            const task = await this.getTask( taskId, { signal : options.signal } );

            if( task.status === 'completed' )
            {
                return await this.getTaskResult( taskId, { signal : options.signal } );
            }

            if( task.status === 'failed' )
            {
                throw new AIError( task.error?.message ?? `MCP task '${taskId}' failed`, 'MCP_TASK_FAILED', { taskId, error : task.error } );
            }

            if( task.status === 'cancelled' )
            {
                throw new AIError( task.message ?? `MCP task '${taskId}' was cancelled`, 'MCP_TASK_CANCELLED', { taskId } );
            }

            if( task.status === 'input_required' && task.inputRequests && task.inputRequests.length > 0 )
            {
                for( const rawReq of task.inputRequests )
                {
                    const validatedReq = validateElicitationRequest( rawReq );
                    let answer: MCPElicitationResult;

                    if( options.onInputRequired )
                    {
                        answer = await options.onInputRequired( validatedReq, task );
                    }
                    else if( this.#elicitationHandler )
                    {
                        answer = await this.#elicitationHandler( validatedReq );
                    }
                    else
                    {
                        throw new AIError(
                            `MCP task '${taskId}' requires input but no onInputRequired or onElicitation handler is registered`,
                            'MCP_ELICITATION_REQUIRED',
                            { taskId }
                        );
                    }

                    const validatedAnswer = validateElicitationResult( answer );

                    await this.updateTask(
                        taskId,
                        validatedReq.elicitationId
                            ? { elicitationId : validatedReq.elicitationId, result : validatedAnswer }
                            : validatedAnswer,
                        { signal : options.signal }
                    );
                }

                continue;
            }

            const delay = options.pollIntervalMs ?? task.pollIntervalMs ?? 25;

            await new Promise<void>( ( resolve, reject ) =>
            {
                const onAbort = (): void =>
                {
                    clearTimeout( timer );
                    reject( new AIError( `Task '${taskId}' polling aborted`, 'MCP_REQUEST_ABORTED', { taskId } ) );
                };

                const timer = setTimeout( () =>
                {
                    options.signal?.removeEventListener( 'abort', onAbort );
                    resolve();
                }, delay );

                options.signal?.addEventListener( 'abort', onAbort, { once : true } );
            } );
        }
    }

    public async connect( options: MCPConnectOptions = {} ): Promise<void>
    {
        this.#strictCapabilities = options.strictCapabilities !== false;
        const mode: MCPProtocolMode = options.mode ?? 'stateful';

        await this.#transport.connect();

        try
        {
            await this.#handshake( mode );
        }
        catch( error: unknown )
        {
            try
            {
                await this.close();
            }
            catch
            {
                // The handshake error is the one worth surfacing.
            }

            throw error;
        }
    }

    async #handshake( mode: MCPProtocolMode ): Promise<void>
    {
        if( mode === 'stateful' )
        {
            await this.#statefulHandshake();

            return;
        }

        const res = await this.request( 'server/discover' );

        if( res.error )
        {
            if( mode === 'auto' && ( res.error.code === JSONRPC_METHOD_NOT_FOUND || res.error.code === MCP_SERVER_NOT_INITIALIZED ) )
            {
                await this.#statefulHandshake();

                return;
            }

            throw new AIError( `MCP server/discover failed: ${res.error.message}`, 'MCP_CLIENT_ERROR', res.error );
        }

        const enteredStateless = this.#applyDiscoverResult( res.result, mode === 'auto' );

        if( !enteredStateless )
        {
            await this.#statefulHandshake();
        }
    }

    #applyDiscoverResult( rawResult: unknown, fallbackIfMissingVersion: boolean ): boolean
    {
        const result = rawResult as Record<string, unknown> | undefined;

        if( !result || typeof result !== 'object' || Array.isArray( result ) )
        {
            throw new AIError( 'MCP server/discover returned no result object', 'MCP_PROTOCOL_ERROR', { result } );
        }

        if( !Array.isArray( result.protocolVersions ) )
        {
            throw new AIError( 'MCP server/discover result is missing a protocolVersions array', 'MCP_PROTOCOL_ERROR', { result } );
        }

        if( !result.protocolVersions.includes( STATELESS_PROTOCOL_VERSION ) )
        {
            if( fallbackIfMissingVersion )
            {
                return false;
            }

            throw new AIError(
                `MCP server does not support stateless protocol version '${STATELESS_PROTOCOL_VERSION}' (server supports: ${result.protocolVersions.map( String ).join( ', ' )})`,
                'MCP_PROTOCOL_VERSION_UNSUPPORTED',
                { requested : STATELESS_PROTOCOL_VERSION, received : result.protocolVersions, supported : [ ...SUPPORTED_PROTOCOL_VERSIONS ] }
            );
        }

        const capabilities = result.capabilities;

        if( !capabilities || typeof capabilities !== 'object' || Array.isArray( capabilities ) )
        {
            throw new AIError( 'MCP server/discover result is missing a capabilities object', 'MCP_PROTOCOL_ERROR', { result } );
        }

        if( result.serverInfo !== undefined && ( !result.serverInfo || typeof result.serverInfo !== 'object' ) )
        {
            throw new AIError( 'MCP server/discover result has a malformed serverInfo', 'MCP_PROTOCOL_ERROR', { result } );
        }

        if( result.instructions !== undefined && typeof result.instructions !== 'string' )
        {
            throw new AIError( 'MCP server/discover result has non-string instructions', 'MCP_PROTOCOL_ERROR', { result } );
        }

        this.#stateless = true;
        this.#negotiatedVersion = STATELESS_PROTOCOL_VERSION;
        this.#serverCapabilities = capabilities as MCPServerCapabilities;
        this.#serverInfo = result.serverInfo as MCPImplementationInfo | undefined;
        this.#instructions = result.instructions as string | undefined;

        this.#transport.setProtocolVersion?.( STATELESS_PROTOCOL_VERSION );
        this.#transport.setStatelessMode?.( true );

        return true;
    }

    async #statefulHandshake(): Promise<void>
    {
        const res = await this.request( 'initialize', 
            {
                protocolVersion : LEGACY_LATEST_PROTOCOL_VERSION,
                capabilities    : this.#clientCapabilities(),
                clientInfo      : CLIENT_INFO
            } );

        if( res.error )
        {
            throw new AIError( `MCP initialize failed: ${res.error.message}`, 'MCP_CLIENT_ERROR', res.error );
        }

        const result = res.result as Record<string, unknown> | undefined;

        if( !result || typeof result !== 'object' || Array.isArray( result ) )
        {
            throw new AIError( 'MCP initialize returned no result object', 'MCP_PROTOCOL_ERROR', { result } );
        }

        if( !isSupportedProtocolVersion( result.protocolVersion ) )
        {
            throw new AIError( 
                `MCP server answered with unsupported protocol version '${String( result.protocolVersion )}' (supported: ${SUPPORTED_PROTOCOL_VERSIONS.join( ', ' )})`, 
                'MCP_PROTOCOL_VERSION_UNSUPPORTED', 
                { requested : LEGACY_LATEST_PROTOCOL_VERSION, received : result.protocolVersion, supported : [ ...SUPPORTED_PROTOCOL_VERSIONS ] } 
            );
        }

        const capabilities = result.capabilities;

        if( !capabilities || typeof capabilities !== 'object' || Array.isArray( capabilities ) )
        {
            throw new AIError( 'MCP initialize result is missing a capabilities object', 'MCP_PROTOCOL_ERROR', { result } );
        }

        if( result.serverInfo !== undefined && ( !result.serverInfo || typeof result.serverInfo !== 'object' ) )
        {
            throw new AIError( 'MCP initialize result has a malformed serverInfo', 'MCP_PROTOCOL_ERROR', { result } );
        }

        if( result.instructions !== undefined && typeof result.instructions !== 'string' )
        {
            throw new AIError( 'MCP initialize result has non-string instructions', 'MCP_PROTOCOL_ERROR', { result } );
        }

        this.#stateless = false;
        this.#negotiatedVersion = result.protocolVersion;
        this.#serverCapabilities = capabilities as MCPServerCapabilities;
        this.#serverInfo = result.serverInfo as MCPImplementationInfo | undefined;
        this.#instructions = result.instructions as string | undefined;

        this.#transport.setProtocolVersion?.( result.protocolVersion );

        await this.#transport.send( 
            {
                jsonrpc : '2.0',
                method  : 'notifications/initialized'
            } );
    }

    /** Sends `ping`; resolves when the server answers, rejects on error or timeout. */
    public async ping( options?: MCPRequestOptions ): Promise<void>
    {
        this.#assertConnected( 'ping' );

        const res = await this.request( 'ping', {}, options );

        this.#unwrap( 'ping', res );
    }

    public async listTools( options?: MCPRequestOptions ): Promise<MCPTool[]>
    {
        this.#requireCapability( 'tools', 'tools/list' );

        return this.#paginate<MCPTool>( 'tools/list', 'tools', options );
    }

    public async listResources( options?: MCPRequestOptions ): Promise<MCPResource[]>
    {
        this.#requireCapability( 'resources', 'resources/list' );

        return this.#paginate<MCPResource>( 'resources/list', 'resources', options );
    }

    public async listResourceTemplates( options?: MCPRequestOptions ): Promise<MCPResourceTemplate[]>
    {
        this.#requireCapability( 'resources', 'resources/templates/list' );

        return this.#paginate<MCPResourceTemplate>( 'resources/templates/list', 'resourceTemplates', options );
    }

    public async readResource( uri: string, options?: MCPRequestOptions ): Promise<MCPResourceContents[]>
    {
        this.#requireCapability( 'resources', 'resources/read' );

        const res = await this.request( 'resources/read', { uri }, options );
        const result = this.#unwrap( 'resources/read', res );

        return validateResourceContents( result.contents, 'resources/read' );
    }

    public async listPrompts( options?: MCPRequestOptions ): Promise<MCPPrompt[]>
    {
        this.#requireCapability( 'prompts', 'prompts/list' );

        return this.#paginate<MCPPrompt>( 'prompts/list', 'prompts', options );
    }

    public async getPrompt( name: string, args: Record<string, string> = {}, options?: MCPRequestOptions ): Promise<MCPGetPromptResult>
    {
        this.#requireCapability( 'prompts', 'prompts/get' );

        const res = await this.request( 'prompts/get', { name, arguments : args }, options );
        const result = this.#unwrap( 'prompts/get', res );

        if( !Array.isArray( result.messages ) )
        {
            throw new AIError( 'MCP prompts/get result is missing a messages array', 'MCP_PROTOCOL_ERROR', { name } );
        }

        return result as unknown as MCPGetPromptResult;
    }

    #assertConnected( method: string ): void
    {
        if( this.#closed )
        {
            throw new AIError( 'MCP client closed', 'MCP_CLIENT_CLOSED' );
        }

        if( !this.#serverCapabilities )
        {
            throw new AIError( `MCP '${method}' called before connect() completed`, 'MCP_NOT_CONNECTED', { method } );
        }
    }

    #requireCapability( capability: MCPCapabilityName, method: string ): void
    {
        this.#assertConnected( method );

        if( this.#strictCapabilities && !this.#serverCapabilities![capability] )
        {
            throw new AIError( 
                `MCP server did not advertise the '${capability}' capability; cannot call '${method}'`, 
                'MCP_CAPABILITY_MISSING', 
                { capability, method } 
            );
        }
    }

    #unwrap( method: string, res: JSONRPCResponse ): Record<string, unknown>
    {
        if( res.error )
        {
            throw new AIError( `MCP ${method} failed: ${res.error.message}`, 'MCP_CLIENT_ERROR', res.error );
        }

        const result = res.result as Record<string, unknown> | undefined;

        if( !result || typeof result !== 'object' || Array.isArray( result ) )
        {
            throw new AIError( `MCP ${method} returned no result object`, 'MCP_PROTOCOL_ERROR', { method } );
        }

        return result;
    }

    async #paginate<T>( method: string, key: string, options?: MCPRequestOptions ): Promise<T[]>
    {
        const items: T[] = [];
        const seen = new Set<string>();
        let cursor: string | undefined;

        for( let page = 0; page < this.#maxPages; page++ )
        {
            const res = await this.request( method, cursor === undefined ? {} : { cursor }, options );
            const result = this.#unwrap( method, res );
            const pageItems = result[key];

            if( !Array.isArray( pageItems ) )
            {
                throw new AIError( `MCP ${method} result is missing the '${key}' array`, 'MCP_PROTOCOL_ERROR', { method, key } );
            }

            items.push( ...( pageItems as T[] ) );

            const next = result.nextCursor;

            if( next === undefined || next === null )
            {
                return items;
            }

            if( typeof next !== 'string' || next === '' )
            {
                throw new AIError( `MCP ${method} returned an invalid nextCursor`, 'MCP_PROTOCOL_ERROR', { method, nextCursor : next } );
            }

            if( seen.has( next ) )
            {
                throw new AIError( `MCP ${method} returned a repeated cursor; refusing to loop`, 'MCP_PAGINATION_LOOP', { method, cursor : next } );
            }

            seen.add( next );
            cursor = next;
        }

        throw new AIError( 
            `MCP ${method} exceeded maxPages (${this.#maxPages}); the server keeps returning nextCursor`, 
            'MCP_PAGINATION_LIMIT', 
            { method, maxPages : this.#maxPages } 
        );
    }

    public async callTool( 
        name: string, 
        args: Record<string, unknown> = {}, 
        options?: MCPCallOptions 
    ): Promise<MCPToolResult>
    {
        this.#requireCapability( 'tools', 'tools/call' );

        const context = options?.context;
        const parentSpan = context?.activeSpan;
        let mcpSpan: Span | undefined;

        if( context?.startSpan )
        {
            mcpSpan = context.startSpan( `mcp:call:${name}`, 
                {
                    kind       : 'mcp',
                    attributes : { 'mcp.tool' : name, 'gen_ai.tool.name' : name }
                } );
        }

        const reqPayload: Record<string, unknown> = 
            {
                name,
                arguments : args
            };

        const meta: Record<string, unknown> = {};

        if( mcpSpan )
        {
            meta.traceId = mcpSpan.traceId;
            meta.parentSpanId = mcpSpan.id;
        }
        else if( parentSpan )
        {
            meta.traceId = parentSpan.traceId;
            meta.parentSpanId = parentSpan.id;
        }

        if( !this.#stateless && this.#tasksOption !== false && this.#serverCapabilities?.tasks )
        {
            meta[MCP_META_KEYS.CLIENT_CAPABILITIES] = this.#clientCapabilities();
        }

        if( Object.keys( meta ).length > 0 )
        {
            reqPayload._meta = meta;
        }

        let res: JSONRPCResponse;

        try
        {
            res = await this.request( 'tools/call', reqPayload, {
                signal    : options?.signal,
                timeoutMs : options?.timeoutMs
            } );
        }
        catch( err: unknown )
        {
            if( mcpSpan )
            {
                mcpSpan.status = 'error';
                mcpSpan.errorDetails = 
                    {
                        message : err instanceof Error ? err.message : String( err )
                    };
                mcpSpan.end();
            }

            throw err;
        }

        if( res.error )
        {
            if( mcpSpan )
            {
                mcpSpan.status = 'error';
                mcpSpan.errorDetails = 
                    {
                        message : res.error.message
                    };
                mcpSpan.end();
            }

            throw new AIError( `MCP tools/call failed: ${res.error.message}`, 'MCP_CLIENT_ERROR', res.error );
        }

        const result = res.result as MCPToolResult;

        if( mcpSpan && result?._meta?.spans && Array.isArray( result._meta.spans ) )
        {
            for( const serializedChild of result._meta.spans )
            {
                const deserializedChild = SpanImpl.fromSerialized( serializedChild );
                mcpSpan.addChild( deserializedChild );
            }
        }

        const reqBytes = Buffer.byteLength( JSON.stringify( reqPayload ) );
        const resBytes = Buffer.byteLength( JSON.stringify( res ) );

        const reportCtx = mcpSpan ? context?.child( { activeSpan : mcpSpan } ) : context;

        this.#reportSpend( {
            category    : 'network',
            subcategory : 'mcp_transport',
            units       : reqBytes + resBytes,
            unitType    : 'bytes'
        }, reportCtx );

        this.#reportSpend( {
            category    : 'mcp',
            subcategory : name,
            units       : 1,
            unitType    : 'call'
        }, reportCtx );

        if( mcpSpan )
        {
            mcpSpan.end();
        }

        return result;
    }

    #reportSpend( entry: CategorySpendInput, context?: ExecutionContext ): void
    {
        if( context )
        {
            context.reportSpend( entry );
        }
        else if( this.#tracker )
        {
            this.#tracker.recordCategorySpend( entry );
        }
    }


    public async toToolDefinitions(): Promise<ToolDefinition[]>
    {
        const tools = await this.listTools();

        return tools.map( ( t ) => 
        {
            return {
                name        : t.name,
                description : t.description ?? '',
                parameters  : t.inputSchema ?? { type : 'object', properties : {} }
            };
        } );
    }

    public async close(): Promise<void>
    {
        this.#closed = true;
        this.#rejectAllPending( new AIError( 'MCP client closed', 'MCP_CLIENT_CLOSED' ) );
        await this.#transport.close();
    }

    #withStatelessMeta( params?: Record<string, unknown> ): Record<string, unknown> | undefined
    {
        if( !this.#stateless )
        {
            return params;
        }

        const existingMeta = ( params?._meta && typeof params._meta === 'object' && !Array.isArray( params._meta ) )
            ? params._meta as Record<string, unknown>
            : {};

        return {
            ...( params ?? {} ),
            _meta :
                {
                    ...existingMeta,
                    [MCP_META_KEYS.PROTOCOL_VERSION]    : STATELESS_PROTOCOL_VERSION,
                    [MCP_META_KEYS.CLIENT_INFO]         : CLIENT_INFO,
                    [MCP_META_KEYS.CLIENT_CAPABILITIES] : this.#clientCapabilities()
                }
        };
    }

    private async request( 
        method: string, 
        params?: Record<string, unknown>,
        options: MCPRequestOptions = {}
    ): Promise<JSONRPCResponse>
    {
        if( this.#closed )
        {
            throw new AIError( 'MCP client closed', 'MCP_CLIENT_CLOSED' );
        }

        const requestParams = method !== 'server/discover' ? this.#withStatelessMeta( params ) : params;

        const id = this.#requestIdCounter++;
        const req: JSONRPCRequest = 
            {
                jsonrpc : '2.0',
                id,
                method,
                params  : requestParams
            };

        const timeoutMs = options.timeoutMs ?? this.#timeoutMs;

        return new Promise<JSONRPCResponse>( ( resolve, reject ) => 
        {
            let settled = false;
            const abortHook: { handler?: () => void } = {};

            const finish = ( res?: JSONRPCResponse, err?: Error ): void => 
            {
                if( settled )
                {
                    return;
                }

                settled = true;
                const pending = this.#pendingRequests.get( id );

                if( pending?.timer )
                {
                    clearTimeout( pending.timer );
                }

                this.#pendingRequests.delete( id );

                if( abortHook.handler )
                {
                    options.signal?.removeEventListener( 'abort', abortHook.handler );
                }

                if( err )
                {
                    reject( err );
                }
                else
                {
                    resolve( res! );
                }
            };

            abortHook.handler = (): void => 
            {
                void this.#sendCancelled( id, method );
                finish( undefined, new AIError( `MCP request '${method}' aborted`, 'MCP_REQUEST_ABORTED', { id, method } ) );
            };

            if( options.signal?.aborted )
            {
                abortHook.handler();

                return;
            }

            const timer = timeoutMs > 0
                ? setTimeout( () => 
                {
                    void this.#sendCancelled( id, method );
                    finish( undefined, new AIError( 
                        `MCP request '${method}' timed out after ${timeoutMs}ms`, 
                        'MCP_REQUEST_TIMEOUT', 
                        { id, method, timeoutMs } 
                    ) );
                }, timeoutMs )
                : undefined;

            this.#pendingRequests.set( id, {
                resolve : ( res ) => {finish( res );},
                reject  : ( err ) => {finish( undefined, err );},
                method,
                timer
            } );

            options.signal?.addEventListener( 'abort', abortHook.handler, { once : true } );

            this.#transport.send( req ).catch( ( err: unknown ) => 
            {
                finish( 
                    undefined, 
                    err instanceof Error ? err : new AIError( String( err ), 'MCP_TRANSPORT_ERROR' ) 
                );
            } );
        } );
    }

    async #sendCancelled( id: string | number, method: string ): Promise<void>
    {
        // MCP spec: do not cancel initialize or server/discover (R40).
        if( method === 'initialize' || method === 'server/discover' )
        {
            return;
        }

        try
        {
            await this.#transport.send( {
                jsonrpc : '2.0',
                method  : 'notifications/cancelled',
                params  : {
                    requestId : id,
                    reason    : 'client cancelled'
                }
            } );
        }
        catch
        {
            // Best-effort cancel notification
        }
    }

    #rejectAllPending( err: Error ): void
    {
        for( const [ id, pending ] of this.#pendingRequests )
        {
            if( pending.timer )
            {
                clearTimeout( pending.timer );
            }

            this.#pendingRequests.delete( id );
            pending.reject( err );
        }
    }

    #reportError( error: unknown ): void
    {
        const err = error instanceof Error ? error : new AIError( String( error ), 'MCP_CLIENT_ERROR' );

        if( this.#onError )
        {
            this.#onError( err );

            return;
        }

        // Nobody asked to handle it; do not swallow it.
        queueMicrotask( () => 
        {
            throw err;
        } );
    }

    #handleServerRequest( req: JSONRPCRequest ): void
    {
        if( this.#closed )
        {
            return;
        }

        if( req.method === 'elicitation/create' && this.#elicitationHandler )
        {
            void this.#handleElicitationRequest( req ).catch( ( err: unknown ) =>
            {
                this.#reportError( err );
            } );

            return;
        }

        const response: JSONRPCResponse = req.method === 'ping'
            ? { jsonrpc : '2.0', id : req.id, result : {} }
            : {
                jsonrpc : '2.0',
                id      : req.id,
                error   : { code : JSONRPC_METHOD_NOT_FOUND, message : `Method '${req.method}' is not supported by this client` }
            };

        this.#transport.send( response ).catch( ( err: unknown ) => 
        {
            this.#reportError( err );
        } );
    }

    async #handleElicitationRequest( req: JSONRPCRequest ): Promise<void>
    {
        let validatedReq: MCPElicitationRequest;

        try
        {
            validatedReq = validateElicitationRequest( req.params );
        }
        catch( err: unknown )
        {
            await this.#transport.send( {
                jsonrpc : '2.0',
                id      : req.id,
                error   : { code : JSONRPC_INVALID_PARAMS, message : err instanceof Error ? err.message : String( err ) }
            } );

            return;
        }

        try
        {
            const rawResult = await this.#elicitationHandler!( validatedReq );
            const result = validateElicitationResult( rawResult );

            await this.#transport.send( {
                jsonrpc : '2.0',
                id      : req.id,
                result
            } );
        }
        catch( err: unknown )
        {
            await this.#transport.send( {
                jsonrpc : '2.0',
                id      : req.id,
                error   : { code : JSONRPC_INTERNAL_ERROR, message : err instanceof Error ? err.message : String( err ) }
            } );
        }
    }

    #dispatchNotification( notification: JSONRPCNotification ): void
    {
        for( const handler of [ ...this.#notificationHandlers ] )
        {
            try
            {
                handler( notification );
            }
            catch( error: unknown )
            {
                this.#reportError( error );
            }
        }
    }

    private handleIncoming( message: JSONRPCMessage ): void
    {
        if( 'method' in message )
        {
            if( 'id' in message && message.id !== undefined )
            {
                this.#handleServerRequest( message as JSONRPCRequest );
            }
            else
            {
                this.#dispatchNotification( message as JSONRPCNotification );
            }

            return;
        }

        if( 'id' in message && message.id !== undefined && ( 'result' in message || 'error' in message ) )
        {
            const pending = this.#pendingRequests.get( message.id );

            if( pending )
            {
                pending.resolve( message as JSONRPCResponse );
            }
        }
    }
}
