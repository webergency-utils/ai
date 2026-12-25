import type { JsonSchema } from '@webergency-utils/typechecker';
import { validateSchema } from '@webergency-utils/typechecker';
import type { ToolDefinition, MessageAttachment } from '../core/types.js';
import { AIError, InvalidInputError } from '../core/error.js';
import type { JsonPatchOp } from '../core/json-patch.js';
import { isStandardSchema, type StandardSchemaLike, type TypedJsonSchema } from '../core/schema.js';
import type { ExecutionContext } from './context.js';

export const TOOL_OUTPUT_SYMBOL = Symbol.for( '@webergency-utils/ai/tool-output' );

export interface ToolProgressEvent
{
    message? : string
    percent? : number
    current? : number
    total?   : number
    data?    : unknown
}

export interface ToolOutputInput
{
    text         : string
    attachments? : MessageAttachment[]
    isError?     : boolean
    metadata?    : Record<string, unknown>
}

export interface ToolOutput extends ToolOutputInput
{
    readonly [ TOOL_OUTPUT_SYMBOL ] : true
}

export function toolOutput( input: ToolOutputInput ): ToolOutput
{
    return {
        [ TOOL_OUTPUT_SYMBOL ] : true,
        text                   : input.text,
        ...( input.attachments !== undefined ? { attachments : input.attachments } : {} ),
        ...( input.isError !== undefined ? { isError : input.isError } : {} ),
        ...( input.metadata !== undefined ? { metadata : input.metadata } : {} )
    };
}

export function isToolOutput( value: unknown ): value is ToolOutput
{
    return typeof value === 'object'
        && value !== null
        && ( value as Record<symbol, unknown> )[ TOOL_OUTPUT_SYMBOL ] === true
        && typeof ( value as { text? : unknown } ).text === 'string';
}

export type ToolExecutionMode = 'server' | 'client';

export interface AgentActivity
{
    id       : string
    kind     : string
    content  : Record<string, unknown>
    replace? : boolean
}

export interface ToolRunOptions
{
    /** Cancellation signal of the surrounding agent run (derived when sibling tools run in parallel). */
    signal?         : AbortSignal
    /** Emits incremental progress updates while a long-running tool executes. */
    reportProgress? : ( progress: ToolProgressEvent ) => void
    /** Reads the current shared UI/run state snapshot. */
    getState?       : () => Readonly<Record<string, unknown>>
    /** Replaces the shared UI/run state and emits an RFC 6902 delta event. */
    setState?       : ( next: Record<string, unknown> ) => void
    /** Applies an RFC 6902 JSON Patch to the shared UI/run state and emits a delta event. */
    patchState?     : ( patch: readonly JsonPatchOp[] ) => void
    /** Emits a keyed activity snapshot or RFC 6902 delta to UI subscribers. */
    emitActivity?   : ( activity: AgentActivity ) => void
}

export type ToolExecutor<TArgs = Record<string, unknown>, TResult = unknown> = 
    ( args: TArgs, context?: ExecutionContext, options?: ToolRunOptions ) => Promise<TResult>;

export type ToolParametersSchema<TArgs = unknown> =
    | JsonSchema
    | Record<string, unknown>
    | TypedJsonSchema<TArgs>
    | StandardSchemaLike<unknown, TArgs>;

export interface ToolConfig<TArgs = Record<string, unknown>, TResult = unknown>
{
    name             : string
    description      : string
    parameters       : ToolParametersSchema<TArgs>
    /** Optional JSON Schema emitted to models when `parameters` is a Standard Schema object without `.jsonSchema`. */
    jsonSchema?      : JsonSchema | Record<string, unknown>
    execute?         : ToolExecutor<TArgs, TResult>
    /** `'server'` (default) runs `execute` in the agent loop; `'client'` pauses the run with an interrupt for frontend execution. */
    execution?       : ToolExecutionMode
    /** When `true`, pauses the run before executing until explicitly approved or denied on `resume()`. */
    requireApproval? : boolean
    /**
     * Set to `false` for tools that must not overlap with any other tool call
     * when the agent runs with `toolConcurrency` greater than 1. Defaults to `true`.
     */
    parallelSafe?    : boolean
}

/**
 * `TArgs` defaults to `any` (not `Record<string, unknown>`) so that the bare `Tool` type used by
 * `Agent`, `JITRetriever` and `createMCPTools` accepts tools created with a concrete argument type
 * (`Tool<{ city: string }>`); the executor parameter is contravariant and would otherwise reject them.
 * Arguments are validated against `parameters` at runtime before the executor is called.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class Tool<TArgs = any, TResult = unknown>
{
    public readonly name            : string;
    public readonly description     : string;
    public readonly parameters      : ToolParametersSchema<TArgs>;
    public readonly execution       : ToolExecutionMode;
    public readonly requireApproval : boolean;
    public readonly parallelSafe    : boolean;
    readonly #jsonSchema?           : JsonSchema | Record<string, unknown>;
    readonly #executor?             : ToolExecutor<TArgs, TResult>;

    constructor( config: ToolConfig<TArgs, TResult> )
    {
        this.name = config.name;
        this.description = config.description;
        this.parameters = config.parameters;
        this.execution = config.execution ?? 'server';
        this.requireApproval = config.requireApproval ?? false;
        this.parallelSafe = config.parallelSafe ?? true;
        this.#jsonSchema = config.jsonSchema;

        if( this.execution !== 'client' && typeof config.execute !== 'function' )
        {
            throw new InvalidInputError( `Server tool '${config.name}' requires an execute handler` );
        }

        this.#executor = config.execute;
    }

    public async run( rawArgs: unknown, context?: ExecutionContext, options?: ToolRunOptions ): Promise<TResult>
    {
        if( !this.#executor )
        {
            throw new AIError( `Client tool '${this.name}' cannot be executed on the server`, 'TOOL_CLIENT_EXECUTION', { toolName : this.name } );
        }

        let validArgs: TArgs;

        if( isStandardSchema( this.parameters ) )
        {
            const stdResult = await this.parameters[ '~standard' ].validate( rawArgs );

            if( stdResult.issues && stdResult.issues.length > 0 )
            {
                const errorMsg = stdResult.issues
                    .map( ( issue ) =>
                    {
                        const pathText = issue.path && issue.path.length > 0
                            ? issue.path.map( ( seg ) => {return typeof seg === 'object' && seg !== null ? String( seg.key ) : String( seg );} ).join( '.' )
                            : 'root';

                        return `${pathText}: ${issue.message}`;
                    } )
                    .join( ', ' );

                throw new InvalidInputError(
                    `Invalid arguments for tool '${this.name}': ${errorMsg}`,
                    stdResult.issues
                );
            }

            validArgs = ( stdResult as { value : TArgs } ).value;
        }
        else if( this.parameters && typeof this.parameters === 'object' && Object.keys( this.parameters ).length > 0 )
        {
            const validation = validateSchema<TArgs>( this.parameters as JsonSchema, rawArgs, 'strip' );

            if( !validation.success )
            {
                const errorMsg = validation.errors && validation.errors.length > 0
                    ? validation.errors.map( ( e ) => `${e.path || 'root'}: ${e.error}` ).join( ', ' )
                    : 'Validation failed';

                throw new InvalidInputError( 
                    `Invalid arguments for tool '${this.name}': ${errorMsg}`, 
                    validation.errors 
                );
            }

            validArgs = validation.data !== undefined ? validation.data : ( ( rawArgs ?? {} ) as TArgs );
        }
        else
        {
            validArgs = ( rawArgs ?? {} ) as TArgs;
        }

        return this.#executor( validArgs, context, options );
    }

    public toDefinition(): ToolDefinition
    {
        const parameters = isStandardSchema( this.parameters )
            ? ( this.#jsonSchema ?? this.parameters.jsonSchema ?? { type : 'object', properties : {} } )
            : this.parameters;

        return {
            name        : this.name,
            description : this.description,
            parameters
        };
    }
}

export function createTool<TArgs, TResult = unknown>(
    config: Omit<ToolConfig<TArgs, TResult>, 'parameters'> & { parameters : TypedJsonSchema<TArgs> | StandardSchemaLike<unknown, TArgs> }
): Tool<TArgs, TResult>;
export function createTool<TArgs = Record<string, unknown>, TResult = unknown>( 
    config: ToolConfig<TArgs, TResult> 
): Tool<TArgs, TResult>;
export function createTool<TArgs = Record<string, unknown>, TResult = unknown>( 
    config: ToolConfig<TArgs, TResult> 
): Tool<TArgs, TResult>
{
    return new Tool<TArgs, TResult>( config );
}

export interface ClientToolConfig
{
    name             : string
    description      : string
    parameters       : JsonSchema | Record<string, unknown>
    requireApproval? : boolean
}

export function createClientTool( config: ClientToolConfig ): Tool
{
    return new Tool(
        {
            name            : config.name,
            description     : config.description,
            parameters      : config.parameters,
            execution       : 'client',
            requireApproval : config.requireApproval
        } );
}
