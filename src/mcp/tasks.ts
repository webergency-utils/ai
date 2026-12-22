import type { ToolDefinition } from '../core/types.js';
import { AIError } from '../core/error.js';
import type { ExecutionContext } from '../agent/context.js';
import { createElicitationRequest, validateElicitationResult } from './elicitation.js';
import { JSONRPC_INTERNAL_ERROR } from './protocol.js';
import type {
    MCPContentItem,
    MCPElicitationRequest,
    MCPElicitationResult,
    MCPTask,
    MCPTaskHandle,
    MCPTaskStatus,
    MCPToolResult
} from './types.js';

export interface MCPTaskController
{
    setStatus( status: MCPTaskStatus, message?: string ): void
    requestInput( req: MCPElicitationRequest ): Promise<MCPElicitationResult>
    readonly signal: AbortSignal
}

export type MCPTaskHandler = (
    args: Record<string, unknown>,
    controller: MCPTaskController,
    context?: ExecutionContext
) => Promise<unknown>;

export interface MCPTaskToolOptions
{
    pollIntervalMs? : number
}

interface PendingInput
{
    request : MCPElicitationRequest
    resolve : ( result: MCPElicitationResult ) => void
    reject  : ( error: Error ) => void
}

interface RegisteredTaskTool
{
    definition      : ToolDefinition
    handler         : MCPTaskHandler
    pollIntervalMs? : number
}

interface TaskEntry
{
    task            : MCPTask
    abortController : AbortController
    pendingInputs   : PendingInput[]
}

const TERMINAL_STATUSES = new Set<MCPTaskStatus>( [ 'completed', 'failed', 'cancelled' ] );

export function formatToolResult( rawResult: unknown ): MCPToolResult
{
    let content: MCPContentItem[];

    if(
        rawResult &&
        typeof rawResult === 'object' &&
        'content' in rawResult &&
        Array.isArray( ( rawResult as { content: unknown } ).content )
    )
    {
        content = ( rawResult as { content: MCPContentItem[] } ).content;
    }
    else
    {
        const text = typeof rawResult === 'string'
            ? rawResult
            : JSON.stringify( rawResult );

        content = [ { type : 'text', text } ];
    }

    const result: MCPToolResult = { content, isError : false };
    const structured = ( rawResult as { structuredContent?: unknown } | null )?.structuredContent;

    if( structured !== undefined && Array.isArray( ( rawResult as { content?: unknown } ).content ) )
    {
        result.structuredContent = structured as Record<string, unknown>;
    }

    return result;
}

/**
 * Manages durable async MCP tool tasks with cooperative abort cancellation and
 * interactive `input_required` elicitation fulfillment via `tasks/update`.
 */
export class MCPTaskManager
{
    readonly #tools = new Map<string, RegisteredTaskTool>();
    readonly #tasks = new Map<string, TaskEntry>();

    public get size(): number
    {
        return this.#tools.size;
    }

    public register( tool: ToolDefinition, handler: MCPTaskHandler, options: MCPTaskToolOptions = {} ): void
    {
        this.#tools.set( tool.name, {
            definition     : tool,
            handler,
            pollIntervalMs : options.pollIntervalMs
        } );
    }

    public has( name: string ): boolean
    {
        return this.#tools.has( name );
    }

    public getRegistered( name: string ): RegisteredTaskTool | undefined
    {
        return this.#tools.get( name );
    }

    public listDefinitions(): ToolDefinition[]
    {
        return [ ...this.#tools.values() ].map( ( entry ) => {return entry.definition;} );
    }

    public start( name: string, args: Record<string, unknown>, context?: ExecutionContext ): MCPTaskHandle
    {
        const registered = this.#tools.get( name );

        if( !registered )
        {
            throw new AIError( `Task tool '${name}' not found`, 'INVALID_INPUT', { name } );
        }

        const taskId = crypto.randomUUID();
        const now = new Date().toISOString();
        const abortController = new AbortController();

        const task: MCPTask =
            {
                taskId,
                status         : 'working',
                toolName       : name,
                pollIntervalMs : registered.pollIntervalMs,
                createdAt      : now,
                updatedAt      : now
            };

        const entry: TaskEntry =
            {
                task,
                abortController,
                pendingInputs : []
            };

        this.#tasks.set( taskId, entry );

        const controller: MCPTaskController =
            {
                signal    : abortController.signal,
                setStatus : ( status: MCPTaskStatus, message?: string ): void =>
                {
                    if( TERMINAL_STATUSES.has( entry.task.status ) ){return;}

                    entry.task.status = status;
                    entry.task.updatedAt = new Date().toISOString();

                    if( message !== undefined )
                    {
                        entry.task.message = message;
                    }
                },
                requestInput : ( rawReq: MCPElicitationRequest ): Promise<MCPElicitationResult> =>
                {
                    if( abortController.signal.aborted || entry.task.status === 'cancelled' )
                    {
                        return Promise.reject( new AIError( `Task '${taskId}' was cancelled`, 'MCP_TASK_CANCELLED', { taskId } ) );
                    }

                    const validated = createElicitationRequest( rawReq );

                    return new Promise<MCPElicitationResult>( ( resolve, reject ) =>
                    {
                        entry.pendingInputs.push( { request : validated, resolve, reject } );
                        entry.task.inputRequests = entry.pendingInputs.map( ( p ) => {return p.request;} );
                        entry.task.status = 'input_required';
                        entry.task.message = validated.message;
                        entry.task.updatedAt = new Date().toISOString();
                    } );
                }
            };

        void this.#run( entry, registered.handler, args, controller, context );

        const handle: MCPTaskHandle =
            {
                resultType : 'task',
                taskId,
                status     : 'working'
            };

        if( registered.pollIntervalMs !== undefined )
        {
            handle.pollIntervalMs = registered.pollIntervalMs;
        }

        return handle;
    }

    async #run(
        entry: TaskEntry,
        handler: MCPTaskHandler,
        args: Record<string, unknown>,
        controller: MCPTaskController,
        context?: ExecutionContext
    ): Promise<void>
    {
        try
        {
            const raw = await handler( args, controller, context );

            if( entry.task.status === 'cancelled' ){return;}

            entry.task.result = formatToolResult( raw );
            entry.task.inputRequests = undefined;
            entry.task.status = 'completed';
            entry.task.updatedAt = new Date().toISOString();
        }
        catch( err: unknown )
        {
            if( entry.task.status === 'cancelled' ){return;}

            entry.task.inputRequests = undefined;
            entry.task.error =
                {
                    code    : JSONRPC_INTERNAL_ERROR,
                    message : err instanceof Error ? err.message : String( err )
                };
            entry.task.status = 'failed';
            entry.task.updatedAt = new Date().toISOString();
        }
    }

    public get( taskId: string ): MCPTask | undefined
    {
        const entry = this.#tasks.get( taskId );

        return entry ? structuredClone( entry.task ) : undefined;
    }

    public result( taskId: string ): { ready: boolean, task: MCPTask } | undefined
    {
        const entry = this.#tasks.get( taskId );

        if( !entry ){return undefined;}

        return {
            ready : TERMINAL_STATUSES.has( entry.task.status ),
            task  : structuredClone( entry.task )
        };
    }

    public update( taskId: string, answers: unknown ): MCPTask | undefined
    {
        const entry = this.#tasks.get( taskId );

        if( !entry ){return undefined;}

        if( entry.task.status !== 'input_required' || entry.pendingInputs.length === 0 )
        {
            throw new AIError( `Task '${taskId}' is not awaiting input (status: ${entry.task.status})`, 'INVALID_INPUT', { taskId, status : entry.task.status } );
        }

        let elicitationId: string | undefined;
        let rawResult: unknown = answers;

        if( answers && typeof answers === 'object' && !Array.isArray( answers ) && 'result' in answers )
        {
            const envelope = answers as { elicitationId?: unknown, result: unknown };

            if( typeof envelope.elicitationId === 'string' && envelope.elicitationId.length > 0 )
            {
                elicitationId = envelope.elicitationId;
            }

            rawResult = envelope.result;
        }

        const validated = validateElicitationResult( rawResult );
        const idx = elicitationId
            ? entry.pendingInputs.findIndex( ( p ) => {return p.request.elicitationId === elicitationId;} )
            : 0;

        if( idx === -1 )
        {
            throw new AIError( `No pending input request '${elicitationId}' on task '${taskId}'`, 'INVALID_INPUT', { taskId, elicitationId } );
        }

        const [ pending ] = entry.pendingInputs.splice( idx, 1 );
        entry.task.inputRequests = entry.pendingInputs.length > 0
            ? entry.pendingInputs.map( ( p ) => {return p.request;} )
            : undefined;

        if( entry.pendingInputs.length === 0 )
        {
            entry.task.status = 'working';
        }

        entry.task.updatedAt = new Date().toISOString();
        pending.resolve( validated );

        return structuredClone( entry.task );
    }

    public cancel( taskId: string, reason?: string ): MCPTask | undefined
    {
        const entry = this.#tasks.get( taskId );

        if( !entry ){return undefined;}

        if( TERMINAL_STATUSES.has( entry.task.status ) )
        {
            return structuredClone( entry.task );
        }

        entry.task.status = 'cancelled';

        if( reason !== undefined )
        {
            entry.task.message = reason;
        }

        entry.task.inputRequests = undefined;
        entry.task.updatedAt = new Date().toISOString();

        const pending = entry.pendingInputs.splice( 0, entry.pendingInputs.length );
        const cancelError = new AIError( reason ?? `Task '${taskId}' was cancelled`, 'MCP_TASK_CANCELLED', { taskId } );

        for( const p of pending )
        {
            p.reject( cancelError );
        }

        entry.abortController.abort( reason );

        return structuredClone( entry.task );
    }

    public list(): MCPTask[]
    {
        return [ ...this.#tasks.values() ].map( ( entry ) => {return structuredClone( entry.task );} );
    }
}
