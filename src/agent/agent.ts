import { getCapabilities, type LanguageModel } from '../core/protocol.js';
import { toJsonSchema, validateSchema } from '../core/schema.js';
import type { ChatMessage, MessageAttachment, ModelRequest, ModelResponse, ToolCall, ToolDefinition } from '../core/types.js';
import type { SpendTracker } from '../spend/tracker.js';
import type { CategorySpendBreakdown } from '../spend/types.js';
import { AIError, BudgetRefusedError, CancelledError, CapabilityError, GuardrailTripwireError, InvalidInputError, type GuardrailStage } from '../core/error.js';
import { applyJsonPatch, diffJsonPatch, type JsonPatchOp } from '../core/json-patch.js';
import { finalizeStream } from '../core/tool-stream.js';
import { applyAgentAttributes, applyModelCallAttributes, applyToolAttributes, captureContent, GENAI_ATTR } from '../trace/genai.js';
import { toTraceparent } from '../trace/propagation.js';
import { createClientTool, isToolOutput, type AgentActivity, type Tool, type ToolProgressEvent } from './tool.js';
import { offloadToolOutput, type ArtifactOffloadConfig } from './artifacts.js';
import { composeHooks, type AgentHookContext, type AgentHooks, type AgentPhaseConfig } from './hooks.js';
import type { CheckpointManager, AgentInterrupt, AgentRunStatus, PendingToolCall } from './checkpoint.js';
import type { JITToolRetriever } from './jit-retriever.js';
import { SimpleExecutionContext, type ExecutionContext } from './context.js';
import type { Span } from '../trace/types.js';
import type { TraceCollector } from '../trace/collector.js';
import { createMeteredModel } from '../providers/metered.js';
import { runOrdered } from './concurrency.js';
import { assertGuardrailConfig, runGuardrails, type AgentGuardrails, type GuardrailVerdict } from './guardrails.js';
import { EventChannel, type AgentEmit, type AgentEvent } from './events.js';
import type { ContextCompactor } from './compaction.js';
import { createSubagentTool, type SubagentToolOptions } from './subagent.js';

export interface AgentConfig
{
    model              : LanguageModel
    instructions?      : string
    tools?             : Tool[]
    maxIterations?     : number
    /** Tool calls of one model turn that may run at once (default 1 = sequential). */
    toolConcurrency?   : number
    /** Input / tool / output checks; a trip throws `GuardrailTripwireError` and saves status `blocked`. */
    guardrails?        : AgentGuardrails
    /** JSON Schema the final answer must satisfy; requires a model with `capabilities.structuredOutput`. */
    outputSchema?      : ModelRequest['outputSchema']
    /**
     * `finalize` (default) runs the tool loop without a schema, then one extra tool-less call
     * with the schema. `inline` sends the schema on every step (needs provider support for schema + tools).
     */
    outputStrategy?    : 'inline' | 'finalize'
    checkpointManager? : CheckpointManager
    spendTracker?      : SpendTracker
    jitRetriever?      : JITToolRetriever
    collector?         : TraceCollector
    /** Optional cache-aware context compactor run before each model step in the loop. */
    compactor?         : ContextCompactor
    /** Named phase configurations (e.g. `{ plan: { ... }, execute: { ... } }`) for dynamic model/toolset switching. */
    phases?            : Record<string, AgentPhaseConfig>
    /** Default starting phase name when `phases` is configured. */
    initialPhase?      : string
    /** Composable lifecycle hooks / middleware invoked around model calls, tool calls, compaction, and errors. */
    hooks?             : AgentHooks | AgentHooks[]
    /** Optional artifact offloading config to spill oversized tool outputs into an `IFileStore`. */
    artifactOffload?   : ArtifactOffloadConfig
    /** When `true`, `runStream()` emits incremental `tool:call_start` / `tool:call_delta` / `tool:call_end` events. */
    streamToolArgs?    : boolean
}

export interface ClientToolResultInput
{
    toolCallId   : string
    name?        : string
    content      : string
    attachments? : MessageAttachment[]
    isError?     : boolean
}

export interface ToolApprovalDecision
{
    toolCallId : string
    approved   : boolean
    reason?    : string
    arguments? : Record<string, unknown>
}

export interface AgentRunOptions
{
    threadId?       : string
    agentId?        : string
    signal?         : AbortSignal
    context?        : ExecutionContext
    collector?      : TraceCollector
    /** Close an interrupted run by marking pending tools as not-executed. */
    interrupted?    : 'abandon'
    /** Override phase for this run (named phase or inline config). */
    phase?          : string | AgentPhaseConfig
    /** Override model for this run. */
    model?          : LanguageModel
    /** Override instructions for this run. */
    instructions?   : string
    /** Override full toolset for this run. */
    tools?          : Tool[]
    /** Allowlist of tool names for this run. */
    allowedTools?   : string[]
    /** Denylist of tool names for this run. */
    deniedTools?    : string[]
    /** Additional per-run lifecycle hooks composed after agent-level hooks. */
    hooks?          : AgentHooks | AgentHooks[]
    /** Stream incremental tool-call argument chunks (`tool:call_start` / `tool:call_delta` / `tool:call_end`). */
    streamToolArgs? : boolean
    /** Additional frontend/client-executed tool definitions merged for this run. */
    clientTools?    : ToolDefinition[]
    /** Initial shared UI/run state snapshot merged with any checkpoint state. */
    state?          : Record<string, unknown>
    /** Live steering queue injected between turns without aborting the active run. */
    steering?       : SteeringQueue
}

export class SteeringQueue
{
    readonly #queue : ChatMessage[] = [];

    public get size(): number
    {
        return this.#queue.length;
    }

    public push( message: string | ChatMessage ): void
    {
        this.#queue.push( typeof message === 'string' ? { role : 'user', content : message } : message );
    }

    public drain(): ChatMessage[]
    {
        if( this.#queue.length === 0 ){return [];}

        return this.#queue.splice( 0, this.#queue.length );
    }
}

export interface AgentRunHandle
{
    readonly events : AsyncGenerator<AgentEvent, void>
    readonly result : Promise<AgentResult>
    steer( message: string | ChatMessage ): void
    abort( reason?: unknown ): void
}

export interface AgentResumeOptions extends Omit<AgentRunOptions, 'threadId' | 'interrupted'>
{
    /** Tool outputs returned by the frontend for pending client-executed tool calls. */
    toolResults? : ClientToolResultInput[]
    /** Approval or denial decisions for pending `requireApproval` tool calls. */
    approvals?   : ToolApprovalDecision[]
}

export interface AgentResult
{
    text           : string
    /** Schema-validated final value when `outputSchema` is set; never fabricated on `step_limit`. */
    output?        : unknown
    messages       : ChatMessage[]
    steps          : number
    spendUSD       : number
    categorySpend? : CategorySpendBreakdown
    threadId?      : string
    runId?         : string
    status?        : AgentRunStatus
    /** Present when `status === 'awaiting_input'` (client tool execution or approval interrupt). */
    interrupt?     : AgentInterrupt
    /** Final shared UI/run state snapshot when state was initialized or modified. */
    state?         : Record<string, unknown>
    traceId?       : string
    span?          : Span
}

interface RunScope
{
    threadId : string
    runId    : string
    agentId  : string
}

interface ToolOutcome
{
    content       : string
    isError       : boolean
    attachments?  : MessageAttachment[]
    artifactPath? : string
}

interface ActivePhaseState
{
    phaseName?      : string
    model           : LanguageModel
    instructions?   : string
    baseTools       : Tool[]
    tools           : Tool[]
    toolDefs        : ToolDefinition[]
    toolMap         : Map<string, Tool>
    toolConcurrency : number
    outputSchema?   : ModelRequest['outputSchema']
}

function filterTools( base: Tool[], allowedTools?: string[], deniedTools?: string[] ): Tool[]
{
    let result = base;

    if( allowedTools !== undefined )
    {
        const allowSet = new Set( allowedTools );

        result = result.filter( ( t ) => {return allowSet.has( t.name );} );
    }

    if( deniedTools !== undefined && deniedTools.length > 0 )
    {
        const denySet = new Set( deniedTools );

        result = result.filter( ( t ) => {return !denySet.has( t.name );} );
    }

    return result;
}

function stringifyToolResult( value: unknown ): string
{
    if( typeof value === 'string' ){return value;}

    if( value === undefined ){return '';}

    return JSON.stringify( value );
}

interface StepResponse
{
    content           : string
    toolCalls?        : ToolCall[]
    reasoningContent? : string
    providerMetadata? : Record<string, unknown>
    usage?            : ModelResponse['usage']
    finishReason?     : ModelResponse['finishReason']
    structured?       : unknown
    /** Model-category spend recorded by the metered model during this call. */
    spendDeltaUSD     : number
}

/** Index of the last assistant message that issued tool calls, or -1. */
function lastToolTurn( messages: ChatMessage[] ): number
{
    for( let i = messages.length - 1; i >= 0; i-- )
    {
        if( messages[ i ]!.role === 'assistant' && ( messages[ i ]!.toolCalls?.length ?? 0 ) > 0 )
        {
            return i;
        }
    }

    return -1;
}

const FINALIZE_PROMPT = 'Provide your final answer now as JSON that satisfies the required output schema. Respond with the JSON only.';

function newId( prefix: string ): string
{
    if( typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' )
    {
        return `${prefix}_${crypto.randomUUID()}`;
    }

    return `${prefix}_${Date.now()}_${Math.random().toString( 36 ).slice( 2, 10 )}`;
}

function classifyToolError( err: unknown ): string
{
    if( err instanceof CancelledError )
    {
        throw err;
    }

    if( err instanceof BudgetRefusedError )
    {
        throw err;
    }

    if( err instanceof Error )
    {
        return `Error: ${err.name}: ${err.message}`;
    }

    return `Error: ${String( err )}`;
}

export class Agent
{
    #model                      : LanguageModel;
    #instructions?              : string;
    #tools                      : Tool[];
    readonly #maxIterations     : number;
    readonly #toolConcurrency   : number;
    readonly #guardrails        : AgentGuardrails;
    #outputSchema?              : ModelRequest['outputSchema'];
    readonly #outputStrategy    : 'inline' | 'finalize';
    readonly #checkpointManager?: CheckpointManager;
    readonly #spendTracker?     : SpendTracker;
    readonly #jitRetriever?     : JITToolRetriever;
    readonly #collector?        : TraceCollector;
    readonly #compactor?        : ContextCompactor;
    readonly #phases            = new Map<string, AgentPhaseConfig>();
    #activePhase?               : string;
    readonly #hooks             : AgentHooks;
    readonly #artifactOffload?  : ArtifactOffloadConfig;
    readonly #streamToolArgs    : boolean;

    constructor( config: AgentConfig )
    {
        this.#model = config.model;
        this.#instructions = config.instructions;
        this.#tools = [ ...( config.tools ?? [] ) ];
        this.#maxIterations = config.maxIterations ?? 10;
        this.#toolConcurrency = config.toolConcurrency ?? 1;
        this.#guardrails = config.guardrails ?? {};

        assertGuardrailConfig( this.#guardrails );

        this.#outputSchema = config.outputSchema;
        this.#outputStrategy = config.outputStrategy ?? 'finalize';

        if( this.#outputStrategy !== 'inline' && this.#outputStrategy !== 'finalize' )
        {
            throw new AIError( `outputStrategy must be 'inline' or 'finalize', got '${String( config.outputStrategy )}'`, 'AGENT_CONFIG', { outputStrategy : config.outputStrategy } );
        }

        if( config.outputStrategy !== undefined && !this.#outputSchema )
        {
            throw new AIError( 'outputStrategy requires an outputSchema', 'AGENT_CONFIG', { outputStrategy : config.outputStrategy } );
        }

        if( this.#outputSchema )
        {
            if( !getCapabilities( this.#model ).structuredOutput )
            {
                throw new CapabilityError( this.#model.provider, 'structuredOutput', `Agent outputSchema needs a model with structured output support (model '${this.#model.model}')` );
            }

            // Compiling is eager: unsupported schema constructs throw here instead of on the first run.
            validateSchema( toJsonSchema( this.#outputSchema ), {}, 'relaxed' );
        }

        if( !Number.isInteger( this.#toolConcurrency ) || this.#toolConcurrency < 1 )
        {
            throw new AIError( `toolConcurrency must be an integer >= 1, got ${String( config.toolConcurrency )}`, 'AGENT_CONFIG', { toolConcurrency : config.toolConcurrency } );
        }

        this.#checkpointManager = config.checkpointManager;
        this.#spendTracker = config.spendTracker;
        this.#jitRetriever = config.jitRetriever;
        this.#collector = config.collector;
        this.#compactor = config.compactor;
        this.#hooks = composeHooks( config.hooks );
        this.#artifactOffload = config.artifactOffload;
        this.#streamToolArgs = config.streamToolArgs ?? false;

        if( config.phases )
        {
            for( const [ name, phaseConfig ] of Object.entries( config.phases ) )
            {
                this.#phases.set( name, { ...phaseConfig, name : phaseConfig.name ?? name } );
            }
        }

        if( config.initialPhase !== undefined )
        {
            if( !this.#phases.has( config.initialPhase ) )
            {
                throw new AIError( `Unknown initialPhase '${config.initialPhase}'`, 'AGENT_UNKNOWN_PHASE', { phase : config.initialPhase } );
            }

            this.#activePhase = config.initialPhase;
        }
    }

    public getModel(): LanguageModel
    {
        return this.#model;
    }

    public setModel( model: LanguageModel ): this
    {
        this.#model = model;

        return this;
    }

    public getInstructions(): string | undefined
    {
        return this.#instructions;
    }

    public setInstructions( instructions: string | undefined ): this
    {
        this.#instructions = instructions;

        return this;
    }

    public getTools(): readonly Tool[]
    {
        return [ ...this.#tools ];
    }

    public setTools( tools: Tool[] ): this
    {
        this.#tools = [ ...tools ];

        return this;
    }

    public addTool( tool: Tool ): this
    {
        const idx = this.#tools.findIndex( ( t ) => {return t.name === tool.name;} );

        if( idx >= 0 )
        {
            this.#tools[ idx ] = tool;
        }
        else
        {
            this.#tools.push( tool );
        }

        return this;
    }

    public removeTool( name: string ): boolean
    {
        const idx = this.#tools.findIndex( ( t ) => {return t.name === name;} );

        if( idx < 0 ){return false;}

        this.#tools.splice( idx, 1 );

        return true;
    }

    public getCheckpointManager(): CheckpointManager | undefined
    {
        return this.#checkpointManager;
    }

    public getPhase(): string | undefined
    {
        return this.#activePhase;
    }

    public setPhase( phaseName: string ): this
    {
        if( !this.#phases.has( phaseName ) )
        {
            throw new AIError( `Unknown phase '${phaseName}'`, 'AGENT_UNKNOWN_PHASE', { phase : phaseName } );
        }

        this.#activePhase = phaseName;

        return this;
    }

    /**
     * Runs the agent to completion. Drains the same step engine as {@link Agent.runStream}
     * (checkpoints, spans and spend exist once); model calls use `generate`.
     */
    public async run( 
        input: string | ChatMessage[], 
        options: AgentRunOptions = {} 
    ): Promise<AgentResult>
    {
        return this.#drain( this.#drive( ( signal, emit ) => {return this.#startRun( input, options, signal, emit, false );}, options.signal ) );
    }

    /**
     * Runs the agent and yields {@link AgentEvent}s as they happen; model calls use `stream`.
     * The final `finish` event carries the {@link AgentResult}. Leaving the loop early
     * (or aborting `options.signal`) cancels the in-flight request and saves an `interrupted` checkpoint.
     */
    public runStream( 
        input: string | ChatMessage[], 
        options: AgentRunOptions = {} 
    ): AsyncGenerator<AgentEvent, void>
    {
        return this.#drive( ( signal, emit ) => {return this.#startRun( input, options, signal, emit, true );}, options.signal );
    }

    public async resume( threadId: string, options: AgentResumeOptions = {} ): Promise<AgentResult>
    {
        return this.#drain( this.#drive( ( signal, emit ) => {return this.#startResume( threadId, options, signal, emit, false );}, options.signal ) );
    }

    public resumeStream( threadId: string, options: AgentResumeOptions = {} ): AsyncGenerator<AgentEvent, void>
    {
        return this.#drive( ( signal, emit ) => {return this.#startResume( threadId, options, signal, emit, true );}, options.signal );
    }

    /**
     * Starts a streaming run returning a handle that lets callers `steer()` messages
     * between turns or `abort()` the run without tearing down the session.
     */
    public start( input: string | ChatMessage[], options: AgentRunOptions = {} ): AgentRunHandle
    {
        const controller = new AbortController();
        const steering = options.steering ?? new SteeringQueue();
        const link = () => {controller.abort( options.signal?.reason );};

        if( options.signal?.aborted )
        {
            link();
        }
        else
        {
            options.signal?.addEventListener( 'abort', link, { once : true } );
        }

        let resolveResult!: ( value: AgentResult ) => void;
        let rejectResult!: ( reason: unknown ) => void;
        const result = new Promise<AgentResult>( ( resolve, reject ) =>
        {
            resolveResult = resolve;
            rejectResult = reject;
        } );

        // Prevent unhandledRejection if the caller only consumes `events`.
        result.catch( () => {} );

        const rawEvents = this.runStream( input, { ...options, steering, signal : controller.signal } );

        async function* wrappedEvents(): AsyncGenerator<AgentEvent, void>
        {
            let finished = false;

            try
            {
                for await ( const event of rawEvents )
                {
                    if( event.type === 'finish' )
                    {
                        finished = true;
                        resolveResult( event.result );
                    }

                    yield event;
                }

                if( !finished )
                {
                    rejectResult( new CancelledError( 'Agent run ended without a finish event' ) );
                }
            }
            catch( err: unknown )
            {
                rejectResult( err );
                throw err;
            }
            finally
            {
                options.signal?.removeEventListener( 'abort', link );
            }
        }

        return {
            events : wrappedEvents(),
            result,
            steer  : ( message: string | ChatMessage ) => {steering.push( message );},
            abort  : ( reason?: unknown ) => {controller.abort( reason ?? new CancelledError( 'Agent run aborted' ) );}
        };
    }

    /** Wraps this agent as a {@link Tool} so a parent agent can delegate tasks to it. */
    public asTool( options: SubagentToolOptions ): Tool
    {
        return createSubagentTool( this, options );
    }

    #assertExpectedFailure( error: unknown ): void
    {
        if( error !== undefined && !( error instanceof CancelledError ) )
        {
            throw error;
        }
    }

    async #drain( events: AsyncGenerator<AgentEvent, void> ): Promise<AgentResult>
    {
        for await ( const event of events )
        {
            if( event.type === 'finish' ){return event.result;}
        }

        throw new AIError( 'Agent run ended without a finish event', 'AGENT_NO_RESULT' );
    }

    /**
     * Runs `start` as the producer of an event channel and yields its events. The producer owns
     * a controller derived from `signal`, so abandoning the iterator cancels the run.
     */
    async* #drive( 
        start: ( signal: AbortSignal, emit: AgentEmit ) => Promise<AgentResult>, 
        signal?: AbortSignal 
    ): AsyncGenerator<AgentEvent, void>
    {
        const controller = new AbortController();
        const channel = new EventChannel<AgentEvent>();
        const link = () => {controller.abort( signal?.reason );};
        let failure: { error: unknown } | undefined;
        let early = true;

        if( signal?.aborted )
        {
            link();
        }
        else
        {
            signal?.addEventListener( 'abort', link, { once : true } );
        }

        const producer = start( controller.signal, ( event ) => {channel.push( event );} ).then( 
            ( result ) => 
            {
                channel.push( { type : 'finish', result } );
                channel.close();
            }, 
            ( error: unknown ) => 
            {
                failure = { error };
                channel.fail( error );
            } 
        );

        try
        {
            for( ;; )
            {
                let step: IteratorResult<AgentEvent, undefined>;

                try
                {
                    step = await channel.next();
                }
                catch( error )
                {
                    early = false;
                    throw error;
                }

                if( step.done )
                {
                    early = false;
                    break;
                }

                if( step.value.type === 'finish' )
                {
                    early = false;
                }

                yield step.value;
            }
        }
        finally
        {
            signal?.removeEventListener( 'abort', link );

            if( early )
            {
                controller.abort( new CancelledError( 'Agent event stream was closed by the consumer' ) );
                await producer;

                // A cancellation is the expected outcome of leaving early; anything else is a real failure.
                this.#assertExpectedFailure( failure?.error );
            }
        }
    }

    async #startRun( 
        input: string | ChatMessage[], 
        options: AgentRunOptions, 
        signal: AbortSignal, 
        emit: AgentEmit, 
        streaming: boolean 
    ): Promise<AgentResult>
    {
        const threadId = options.threadId ?? newId( 'thread' );
        const agentId = options.agentId ?? 'agent_default';
        const collector = options.collector ?? this.#collector;

        if( this.#checkpointManager && options.threadId )
        {
            const latest = await this.#checkpointManager.getLatestCheckpoint( options.threadId );

            if( latest?.status === 'interrupted' || latest?.status === 'awaiting_input' )
            {
                if( options.interrupted === 'abandon' )
                {
                    return this.#abandon( latest );
                }

                throw new Error( 
                    `Thread '${options.threadId}' has an ${latest.status} run; call resume(threadId) or run(..., { interrupted: 'abandon' })` 
                );
            }
        }

        return this.#executeRun( {
            input,
            threadId,
            agentId,
            collector,
            options,
            signal,
            emit,
            streaming,
            hydrate : false
        } );
    }

    async #startResume( 
        threadId: string, 
        options: AgentResumeOptions, 
        signal: AbortSignal, 
        emit: AgentEmit, 
        streaming: boolean 
    ): Promise<AgentResult>
    {
        if( !this.#checkpointManager )
        {
            throw new Error( 'Cannot resume without a checkpointManager' );
        }

        const latest = await this.#checkpointManager.getLatestCheckpoint( threadId );

        if( !latest || ( latest.status !== 'interrupted' && latest.status !== 'awaiting_input' ) )
        {
            throw new Error( `No interrupted run found for thread '${threadId}'` );
        }

        return this.#executeRun( {
            input      : latest.originalInput ?? [],
            threadId,
            agentId    : options.agentId ?? 'agent_default',
            collector  : options.collector ?? this.#collector,
            options    : { ...options, threadId },
            resumeOpts : options,
            signal,
            emit,
            streaming,
            hydrate    : true,
            checkpoint : latest
        } );
    }

    async #abandon( 
        latest: NonNullable<Awaited<ReturnType<CheckpointManager['getLatestCheckpoint']>>>
    ): Promise<AgentResult>
    {
        const messages = [ ...latest.messages ];
        const pending = latest.pendingToolCalls ?? [];

        for( const tc of pending )
        {
            if( latest.completedToolIds?.includes( tc.id ) )
            {
                continue;
            }

            messages.push( {
                role       : 'tool',
                toolCallId : tc.id,
                name       : tc.name,
                content    : 'Error: tool call not executed (run abandoned)'
            } );
        }

        if( this.#checkpointManager )
        {
            await this.#checkpointManager.saveCheckpoint( {
                threadId         : latest.threadId,
                runId            : latest.runId,
                sequence         : latest.sequence + 1,
                stepIndex        : latest.stepIndex,
                runStepCount     : latest.runStepCount,
                messages,
                spendUSD         : latest.spendUSD,
                status           : 'abandoned',
                originalInput    : latest.originalInput,
                pendingToolCalls : [],
                completedToolIds : [
                    ...( latest.completedToolIds ?? [] ),
                    ...pending.map( ( p ) => {return p.id;} )
                ]
            } );
        }

        return {
            text     : '',
            messages,
            steps    : latest.runStepCount,
            spendUSD : latest.spendUSD,
            threadId : latest.threadId,
            runId    : latest.runId,
            status   : 'abandoned'
        };
    }

    async #executeRun( args: {
        input: string | ChatMessage[]
        threadId: string
        agentId: string
        collector?: TraceCollector
        options: AgentRunOptions
        resumeOpts?: AgentResumeOptions
        signal: AbortSignal
        emit: AgentEmit
        streaming: boolean
        hydrate: boolean
        checkpoint?: NonNullable<Awaited<ReturnType<CheckpointManager['getLatestCheckpoint']>>>
    } ): Promise<AgentResult>
    {
        const { input, threadId, agentId, collector, options, resumeOpts, signal, emit, streaming, hydrate, checkpoint } = args;

        const context = options.context ?? ( 
            collector ? 
                collector.createExecutionContext( {
                    threadId,
                    agentId,
                    tracker : this.#spendTracker
                } ) : 
                new SimpleExecutionContext( {
                    threadId,
                    agentId,
                    tracker : this.#spendTracker
                } )
        );

        const runId = hydrate && checkpoint ? checkpoint.runId : newId( 'run' );
        let messages: ChatMessage[] = [];
        let totalSpendUSD = 0;
        let runStepCount = 0;
        let sequence = 0;
        let pendingToolCalls: PendingToolCall[] = [];
        let completedToolIds: string[] = [];
        let activeInterrupt: AgentInterrupt | undefined;
        let runState: Record<string, unknown> = {};
        let hasState = false;
        const activities = new Map<string, Record<string, unknown>>();
        const approvedCallIds = new Set<string>();
        const streamToolArgs = options.streamToolArgs ?? this.#streamToolArgs;
        let status: AgentRunStatus = 'running';
        let finalText = '';
        let output: unknown;
        /** Length of `messages` a `blocked` checkpoint rolls back to (never leaves dangling tool calls). */
        let safeLength = 0;

        if( hydrate && checkpoint )
        {
            messages = [ ...checkpoint.messages ];
            totalSpendUSD = checkpoint.spendUSD;
            runStepCount = checkpoint.runStepCount;
            sequence = checkpoint.sequence;
            pendingToolCalls = checkpoint.pendingToolCalls ? [ ...checkpoint.pendingToolCalls ] : [];
            completedToolIds = checkpoint.completedToolIds ? [ ...checkpoint.completedToolIds ] : [];
            activeInterrupt = checkpoint.interrupt ? structuredClone( checkpoint.interrupt ) : undefined;

            if( checkpoint.state && Object.keys( checkpoint.state ).length > 0 )
            {
                runState = structuredClone( checkpoint.state );
                hasState = true;
            }

            const openTurn = pendingToolCalls.length > 0 ? lastToolTurn( messages ) : -1;

            safeLength = openTurn >= 0 ? openTurn : messages.length;
        }
        else
        {
            if( this.#checkpointManager && options.threadId )
            {
                const latest = await this.#checkpointManager.getLatestCheckpoint( options.threadId );

                if( latest && ( latest.status === 'completed' || latest.status === 'abandoned' || latest.status === 'step_limit' || latest.status === 'blocked' ) )
                {
                    messages = [ ...latest.messages ];
                    totalSpendUSD = latest.spendUSD;

                    if( latest.state && Object.keys( latest.state ).length > 0 )
                    {
                        runState = structuredClone( latest.state );
                        hasState = true;
                    }
                }
            }

            safeLength = messages.length;

            if( typeof input === 'string' )
            {
                messages.push( { role : 'user', content : input } );
            }
            else if( Array.isArray( input ) && input.length > 0 )
            {
                messages.push( ...input );
            }
        }

        if( options.state !== undefined )
        {
            runState = { ...runState, ...structuredClone( options.state ) };
            hasState = true;
        }

        const stateApi = {
            getState : (): Readonly<Record<string, unknown>> =>
            {
                return structuredClone( runState );
            },
            setState : ( next: Record<string, unknown> ): void =>
            {
                const cloned = structuredClone( next );
                const delta = diffJsonPatch( runState, cloned );

                runState = cloned;
                hasState = true;

                if( delta.length > 0 )
                {
                    emit( { type : 'state:delta', delta } );
                }
            },
            patchState : ( patch: readonly JsonPatchOp[] ): void =>
            {
                if( patch.length === 0 ){return;}

                runState = applyJsonPatch( runState, patch );
                hasState = true;
                emit( { type : 'state:delta', delta : structuredClone( [ ...patch ] ) } );
            },
            emitActivity : ( activity: AgentActivity ): void =>
            {
                const prev = activities.get( activity.id );
                const nextContent = structuredClone( activity.content );

                if( !prev || activity.replace )
                {
                    activities.set( activity.id, nextContent );
                    emit( {
                        type    : 'activity:snapshot',
                        id      : activity.id,
                        kind    : activity.kind,
                        content : nextContent
                    } );

                    return;
                }

                const delta = diffJsonPatch( prev, nextContent );

                if( delta.length > 0 )
                {
                    activities.set( activity.id, nextContent );
                    emit( {
                        type : 'activity:delta',
                        id   : activity.id,
                        kind : activity.kind,
                        delta
                    } );
                }
            }
        };

        const inputMessages = messages.slice( safeLength );
        const scope: RunScope = { threadId, runId, agentId };
        const runHooks = options.hooks ? composeHooks( this.#hooks, options.hooks ) : this.#hooks;

        let baseTools = [ ...this.#tools ];

        if( this.#jitRetriever && typeof input === 'string' )
        {
            baseTools = await this.#jitRetriever.retrieveTools( input );
        }

        if( options.clientTools && options.clientTools.length > 0 )
        {
            for( const def of options.clientTools )
            {
                const existingIdx = baseTools.findIndex( ( t ) => {return t.name === def.name;} );
                const clientTool = createClientTool( {
                    name        : def.name,
                    description : def.description,
                    parameters  : def.parameters
                } );

                if( existingIdx >= 0 )
                {
                    baseTools[ existingIdx ] = clientTool;
                }
                else
                {
                    baseTools.push( clientTool );
                }
            }
        }

        const active: ActivePhaseState = {
            phaseName       : undefined,
            model           : this.#model,
            instructions    : this.#instructions,
            baseTools,
            tools           : baseTools,
            toolDefs        : baseTools.map( ( t ) => {return t.toDefinition();} ),
            toolMap         : new Map<string, Tool>( baseTools.map( ( t ) => [ t.name, t ] ) ),
            toolConcurrency : this.#toolConcurrency,
            outputSchema    : this.#outputSchema
        };

        const resolvePhase = ( spec: string | AgentPhaseConfig ): AgentPhaseConfig =>
        {
            if( typeof spec === 'string' )
            {
                const found = this.#phases.get( spec );

                if( !found )
                {
                    throw new AIError( `Unknown phase '${spec}'`, 'AGENT_UNKNOWN_PHASE', { phase : spec } );
                }

                return found;
            }

            return spec;
        };

        const syncTools = ( tools: Tool[] ): void =>
        {
            active.tools = tools;
            active.toolDefs = tools.map( ( t ) => {return t.toDefinition();} );
            active.toolMap = new Map<string, Tool>( tools.map( ( t ) => [ t.name, t ] ) );
        };

        const applyPhase = (
            spec: string | AgentPhaseConfig,
            stepIndex: number,
            emitEvent: boolean
        ): void =>
        {
            const cfg = resolvePhase( spec );
            const prevPhase = active.phaseName;
            const prevModelKey = `${active.model.provider}:${active.model.model}`;
            const prevToolKey = active.tools.map( ( t ) => {return t.name;} ).join( ',' );

            const nextPhaseName = typeof spec === 'string' ? spec : ( cfg.name ?? prevPhase );
            const nextModel = cfg.model ?? active.model;
            const nextBaseTools = cfg.tools !== undefined ? [ ...cfg.tools ] : active.baseTools;
            const nextTools = filterTools( nextBaseTools, cfg.allowedTools, cfg.deniedTools );
            const nextOutputSchema = cfg.outputSchema === null
                ? undefined
                : ( cfg.outputSchema !== undefined ? cfg.outputSchema : active.outputSchema );

            if( nextOutputSchema && !getCapabilities( nextModel ).structuredOutput )
            {
                throw new CapabilityError( nextModel.provider, 'structuredOutput', `Phase '${nextPhaseName ?? 'inline'}' outputSchema needs structured output support (model '${nextModel.model}')` );
            }

            active.phaseName = nextPhaseName;
            active.model = nextModel;

            if( cfg.instructions !== undefined )
            {
                active.instructions = cfg.instructions;
            }

            active.baseTools = nextBaseTools;
            syncTools( nextTools );

            if( cfg.toolConcurrency !== undefined )
            {
                active.toolConcurrency = cfg.toolConcurrency;
            }

            active.outputSchema = nextOutputSchema;

            const nextModelKey = `${active.model.provider}:${active.model.model}`;
            const nextToolKey = active.tools.map( ( t ) => {return t.name;} ).join( ',' );

            if( emitEvent && ( prevPhase !== active.phaseName || prevModelKey !== nextModelKey || prevToolKey !== nextToolKey ) )
            {
                emit( {
                    type     : 'phase:change',
                    step     : stepIndex,
                    ...( prevPhase !== undefined ? { from : prevPhase } : {} ),
                    to       : active.phaseName ?? 'default',
                    model    : active.model.model,
                    provider : active.model.provider,
                    tools    : active.tools.map( ( t ) => {return t.name;} )
                } );
            }
        };

        if( this.#activePhase !== undefined )
        {
            applyPhase( this.#activePhase, 0, false );
        }

        if( options.phase !== undefined )
        {
            applyPhase( options.phase, 0, false );
        }

        if( options.model !== undefined || options.instructions !== undefined || options.tools !== undefined || options.allowedTools !== undefined || options.deniedTools !== undefined )
        {
            applyPhase( {
                model        : options.model,
                instructions : options.instructions,
                tools        : options.tools,
                allowedTools : options.allowedTools,
                deniedTools  : options.deniedTools
            }, 0, false );
        }

        const makeHookCtx = ( stepIndex: number, ctx: ExecutionContext ): AgentHookContext =>
        {
            return {
                threadId,
                runId,
                agentId,
                step         : stepIndex,
                ...( active.phaseName !== undefined ? { phase : active.phaseName } : {} ),
                model        : active.model,
                context      : ctx,
                signal,
                messages,
                getState     : stateApi.getState,
                setState     : stateApi.setState,
                patchState   : stateApi.patchState,
                emitActivity : stateApi.emitActivity
            };
        };

        const save = async ( nextStatus: AgentRunStatus ): Promise<void> => 
        {
            if( !this.#checkpointManager )
            {
                return;
            }

            sequence += 1;
            await this.#checkpointManager.saveCheckpoint( {
                threadId,
                runId,
                sequence,
                stepIndex        : runStepCount,
                runStepCount,
                messages,
                state            : runState,
                spendUSD         : this.#spendTracker ? this.#spendTracker.totalSpendUSD : totalSpendUSD,
                status           : nextStatus,
                originalInput    : input,
                pendingToolCalls : pendingToolCalls.length > 0 ? pendingToolCalls : undefined,
                completedToolIds : completedToolIds.length > 0 ? completedToolIds : undefined,
                interrupt        : nextStatus === 'awaiting_input' ? activeInterrupt : undefined
            } );
        };

        const partitionToolCalls = ( calls: PendingToolCall[] ): { immediate : PendingToolCall[], paused : PendingToolCall[] } =>
        {
            const immediate: PendingToolCall[] = [];
            const paused: PendingToolCall[] = [];

            for( const tc of calls )
            {
                const tool = active.toolMap.get( tc.name );
                const isClient = tool?.execution === 'client';
                const needsApproval = Boolean( tool?.requireApproval ) && !approvedCallIds.has( tc.id );

                if( isClient || needsApproval )
                {
                    paused.push( tc );
                }
                else
                {
                    immediate.push( tc );
                }
            }

            return { immediate, paused };
        };

        const buildInterrupt = ( paused: PendingToolCall[] ): AgentInterrupt =>
        {
            const hasClient = paused.some( ( tc ) => {return active.toolMap.get( tc.name )?.execution === 'client';} );

            return {
                kind      : hasClient ? 'client_tool' : 'approval',
                toolCalls : paused
            };
        };

        /** Appends a tool result message and checkpoints it; called once per call, in model-call order. */
        const commitTool = async ( tc: PendingToolCall, outcome: ToolOutcome ): Promise<void> => 
        {
            messages.push( {
                role       : 'tool',
                toolCallId : tc.id,
                name       : tc.name,
                content    : outcome.content,
                ...( outcome.attachments && outcome.attachments.length > 0 ? { attachments : outcome.attachments } : {} )
            } );
            completedToolIds.push( tc.id );
            emit( {
                type       : 'tool:result',
                step       : Math.max( 0, runStepCount - 1 ),
                toolCallId : tc.id,
                name       : tc.name,
                content    : outcome.content,
                isError    : outcome.isError,
                ...( outcome.attachments && outcome.attachments.length > 0 ? { attachments : outcome.attachments } : {} ),
                ...( outcome.artifactPath !== undefined ? { artifactPath : outcome.artifactPath } : {} )
            } );

            await save( 'interrupted' );
        };

        // Run marker before the first model call (KTD5).
        if( !hydrate )
        {
            await save( 'running' );
        }

        if( hasState )
        {
            emit( { type : 'state:snapshot', state : structuredClone( runState ) } );
        }

        return context.withSpan( 
            'agent:run', 
            async ( runSpan, runCtx ) => 
            {
                runSpan.setAttribute( 'agent.id', agentId );
                runSpan.setAttribute( 'agent.threadId', threadId );
                runSpan.setAttribute( 'agent.runId', runId );
                applyAgentAttributes( runSpan, { id : agentId, threadId } );

                try
                {
                    if( !hydrate )
                    {
                        this.#enforce( 
                            'input', 
                            await runGuardrails( 'input', this.#guardrails.input, { messages : inputMessages }, { ...scope, context : runCtx, signal } ) 
                        );

                        safeLength = messages.length;
                    }

                    // Resume mid-batch: apply client tool outputs / approvals and finish remaining server tools.
                    if( hydrate && pendingToolCalls.length > 0 )
                    {
                        const remaining = pendingToolCalls.filter( 
                            ( tc ) => {return !completedToolIds.includes( tc.id );} 
                        );

                        if( checkpoint?.status === 'awaiting_input' )
                        {
                            const resultMap = new Map( ( resumeOpts?.toolResults ?? [] ).map( ( r ) => [ r.toolCallId, r ] ) );
                            const approvalMap = new Map( ( resumeOpts?.approvals ?? [] ).map( ( a ) => [ a.toolCallId, a ] ) );
                            const toExecute: PendingToolCall[] = [];
                            const stillPaused: PendingToolCall[] = [];

                            for( const tc of remaining )
                            {
                                const tool = active.toolMap.get( tc.name );

                                if( tool?.execution === 'client' )
                                {
                                    const supplied = resultMap.get( tc.id );

                                    if( supplied )
                                    {
                                        await commitTool( tc, {
                                            content     : supplied.content,
                                            attachments : supplied.attachments,
                                            isError     : supplied.isError ?? false
                                        } );
                                    }
                                    else
                                    {
                                        stillPaused.push( tc );
                                    }
                                }
                                else if( tool?.requireApproval )
                                {
                                    const decision = approvalMap.get( tc.id );

                                    if( !decision )
                                    {
                                        stillPaused.push( tc );
                                    }
                                    else if( !decision.approved )
                                    {
                                        await commitTool( tc, {
                                            content : `Error: tool call denied by user${decision.reason ? `: ${decision.reason}` : ''}`,
                                            isError : true
                                        } );
                                    }
                                    else
                                    {
                                        approvedCallIds.add( tc.id );
                                        toExecute.push( decision.arguments ? { ...tc, arguments : decision.arguments } : tc );
                                    }
                                }
                                else
                                {
                                    toExecute.push( tc );
                                }
                            }

                            if( toExecute.length > 0 )
                            {
                                await this.#executeTools( toExecute, active, runCtx, signal, scope, runStepCount, runHooks, makeHookCtx, applyPhase, emit, stateApi, commitTool );
                            }

                            if( stillPaused.length > 0 )
                            {
                                pendingToolCalls = stillPaused;
                                activeInterrupt = buildInterrupt( stillPaused );
                                await save( 'awaiting_input' );
                                emit( { type : 'agent:interrupt', step : runStepCount, interrupt : activeInterrupt } );

                                return {
                                    text          : '',
                                    messages,
                                    steps         : runStepCount,
                                    spendUSD      : this.#spendTracker ? this.#spendTracker.totalSpendUSD : totalSpendUSD,
                                    categorySpend : this.#spendTracker?.categorySpend,
                                    threadId,
                                    runId,
                                    status        : 'awaiting_input',
                                    interrupt     : activeInterrupt,
                                    ...( hasState ? { state : structuredClone( runState ) } : {} ),
                                    traceId       : runSpan.traceId,
                                    span          : runSpan
                                };
                            }
                        }
                        else
                        {
                            const { immediate, paused } = partitionToolCalls( remaining );

                            if( immediate.length > 0 )
                            {
                                await this.#executeTools( immediate, active, runCtx, signal, scope, runStepCount, runHooks, makeHookCtx, applyPhase, emit, stateApi, commitTool );
                            }

                            if( paused.length > 0 )
                            {
                                pendingToolCalls = paused;
                                activeInterrupt = buildInterrupt( paused );
                                await save( 'awaiting_input' );
                                emit( { type : 'agent:interrupt', step : runStepCount, interrupt : activeInterrupt } );

                                return {
                                    text          : '',
                                    messages,
                                    steps         : runStepCount,
                                    spendUSD      : this.#spendTracker ? this.#spendTracker.totalSpendUSD : totalSpendUSD,
                                    categorySpend : this.#spendTracker?.categorySpend,
                                    threadId,
                                    runId,
                                    status        : 'awaiting_input',
                                    interrupt     : activeInterrupt,
                                    ...( hasState ? { state : structuredClone( runState ) } : {} ),
                                    traceId       : runSpan.traceId,
                                    span          : runSpan
                                };
                            }
                        }

                        pendingToolCalls = [];
                        activeInterrupt = undefined;
                        safeLength = messages.length;
                        await save( 'running' );
                    }

                    while( runStepCount < this.#maxIterations )
                    {
                        this.#assertNotAborted( signal );

                        const stepIndex = runStepCount;
                        const stepContinue = await runCtx.withSpan( 
                            `agent:step:${stepIndex}`, 
                            async ( stepSpan, stepCtx ) => 
                            {
                                stepSpan.setAttribute( 'step.index', stepIndex );
                                emit( { type : 'step:start', step : stepIndex } );

                                if( options.steering && options.steering.size > 0 )
                                {
                                    const steered = options.steering.drain();

                                    for( const msg of steered )
                                    {
                                        messages.push( msg );
                                        emit( { type : 'agent:steer', step : stepIndex, message : msg } );
                                    }

                                    safeLength = messages.length;
                                    await save( 'running' );
                                }

                                if( this.#compactor )
                                {
                                    const originalMessages = messages.length;
                                    const compacted = await this.#compactor.compact( messages,
                                        {
                                            provider : active.model.provider,
                                            model    : active.model.model,
                                            signal
                                        } );

                                    if( compacted.compacted )
                                    {
                                        let nextMessages = compacted.messages;

                                        if( runHooks.onCompact )
                                        {
                                            const compactRes = await runHooks.onCompact(
                                                {
                                                    originalMessages,
                                                    messages              : nextMessages,
                                                    estimatedTokensBefore : compacted.estimatedTokensBefore,
                                                    estimatedTokensAfter  : compacted.estimatedTokensAfter,
                                                    preservedPrefixCount  : compacted.preservedPrefixCount
                                                },
                                                makeHookCtx( stepIndex, stepCtx )
                                            );

                                            if( compactRes?.messages !== undefined )
                                            {
                                                nextMessages = compactRes.messages;
                                            }
                                        }

                                        messages.splice( 0, messages.length, ...nextMessages );
                                        safeLength = Math.min( safeLength, messages.length );
                                        emit(
                                            {
                                                type                  : 'agent:compact',
                                                step                  : stepIndex,
                                                originalMessages,
                                                compactedMessages     : nextMessages.length,
                                                estimatedTokensBefore : compacted.estimatedTokensBefore,
                                                estimatedTokensAfter  : compacted.estimatedTokensAfter,
                                                preservedPrefixCount  : compacted.preservedPrefixCount
                                            } );
                                    }
                                }

                                const response = await this.#callModel( {
                                    stepCtx,
                                    stepIndex,
                                    streaming,
                                    streamToolArgs,
                                    signal,
                                    emit,
                                    messages,
                                    active,
                                    hooks        : runHooks,
                                    makeHookCtx,
                                    applyPhase,
                                    threadId,
                                    agentId,
                                    outputSchema : this.#outputStrategy === 'inline' ? active.outputSchema : undefined
                                } );

                                totalSpendUSD += response.spendDeltaUSD;
                                runStepCount++;

                                const toolCalls = response.toolCalls ?? [];

                                if( toolCalls.length > 0 )
                                {
                                    messages.push( {
                                        role    : 'assistant',
                                        content : response.content,
                                        toolCalls,
                                        ...( response.reasoningContent !== undefined ? { reasoningContent : response.reasoningContent } : {} ),
                                        ...( response.providerMetadata !== undefined ? { providerMetadata : response.providerMetadata } : {} )
                                    } );

                                    pendingToolCalls = toolCalls.map( ( tc ) => 
                                    {
                                        return {
                                            id        : tc.id,
                                            name      : tc.name,
                                            arguments : tc.arguments
                                        };
                                    } );

                                    await save( 'interrupted' );

                                    for( const tc of toolCalls )
                                    {
                                        emit( { type : 'tool:call', step : stepIndex, toolCall : tc } );
                                    }

                                    // Calls already committed (by id) are skipped, matching the checkpoint resume contract.
                                    const uncompleted = pendingToolCalls.filter( ( tc ) => {return !completedToolIds.includes( tc.id );} );
                                    const { immediate, paused } = partitionToolCalls( uncompleted );

                                    if( immediate.length > 0 )
                                    {
                                        await this.#executeTools( 
                                            immediate, 
                                            active, stepCtx, signal, scope, stepIndex, runHooks, makeHookCtx, applyPhase, emit, stateApi, commitTool 
                                        );
                                    }

                                    if( paused.length > 0 )
                                    {
                                        pendingToolCalls = paused;
                                        activeInterrupt = buildInterrupt( paused );
                                        status = 'awaiting_input';
                                        await save( 'awaiting_input' );
                                        emit( { type : 'agent:interrupt', step : stepIndex, interrupt : activeInterrupt } );

                                        return false;
                                    }

                                    pendingToolCalls = [];
                                    activeInterrupt = undefined;
                                    safeLength = messages.length;
                                    await save( 'running' );

                                    emit( { type : 'step:finish', step : stepIndex, usage : response.usage, finishReason : response.finishReason, toolCalls : toolCalls.length } );

                                    return true;
                                }

                                let structured: unknown;

                                if( active.outputSchema )
                                {
                                    if( this.#outputStrategy === 'inline' )
                                    {
                                        structured = response.structured;
                                    }
                                    else
                                    {
                                        // `finalize`: one extra tool-less call over the history; it is a step of its own and cannot be starved by maxIterations.
                                        const finalizeIndex = runStepCount;

                                        emit( { type : 'step:start', step : finalizeIndex } );

                                        const finalized = await stepCtx.withSpan( 
                                            'agent:finalize', 
                                            ( finalizeSpan, finalizeCtx ) => 
                                            {
                                                finalizeSpan.setAttribute( 'step.index', finalizeIndex );

                                                const assistantMessage: ChatMessage = {
                                                    role    : 'assistant',
                                                    content : response.content,
                                                    ...( response.providerMetadata !== undefined ? { providerMetadata : response.providerMetadata } : {} )
                                                };

                                                return this.#callModel( {
                                                    stepCtx      : finalizeCtx,
                                                    stepIndex    : finalizeIndex,
                                                    streaming,
                                                    signal,
                                                    emit,
                                                    messages     : [ ...messages, assistantMessage, { role : 'user', content : FINALIZE_PROMPT } ],
                                                    active,
                                                    hooks        : runHooks,
                                                    makeHookCtx,
                                                    applyPhase,
                                                    threadId,
                                                    agentId,
                                                    disableTools : true,
                                                    outputSchema : active.outputSchema
                                                } );
                                            }, 
                                            { kind : 'agent' } 
                                        );

                                        totalSpendUSD += finalized.spendDeltaUSD;
                                        runStepCount++;

                                        if( finalized.toolCalls && finalized.toolCalls.length > 0 )
                                        {
                                            throw new InvalidInputError( 'The model issued tool calls on the tool-free structured output turn', { toolCalls : finalized.toolCalls } );
                                        }

                                        structured = finalized.structured;
                                        emit( { type : 'step:finish', step : finalizeIndex, usage : finalized.usage, finishReason : finalized.finishReason, toolCalls : 0 } );
                                    }

                                    if( structured === undefined )
                                    {
                                        throw new InvalidInputError( 'outputSchema was set but the model returned no structured output', { text : response.content } );
                                    }

                                    this.#assertValidOutput( structured, active.outputSchema );
                                }

                                this.#enforce( 
                                    'output', 
                                    await runGuardrails( 'output', this.#guardrails.output, { text : response.content, ...( active.outputSchema ? { output : structured } : {} ) }, { ...scope, context : stepCtx, signal } ) 
                                );

                                output = structured;
                                finalText = response.content;
                                messages.push( {
                                    role    : 'assistant',
                                    content : finalText,
                                    ...( response.providerMetadata !== undefined ? { providerMetadata : response.providerMetadata } : {} )
                                } );

                                if( options.steering && options.steering.size > 0 )
                                {
                                    const steered = options.steering.drain();

                                    for( const msg of steered )
                                    {
                                        messages.push( msg );
                                        emit( { type : 'agent:steer', step : stepIndex, message : msg } );
                                    }

                                    safeLength = messages.length;
                                    await save( 'running' );
                                    emit( { type : 'step:finish', step : stepIndex, usage : response.usage, finishReason : response.finishReason, toolCalls : 0 } );

                                    return true;
                                }

                                status = 'completed';
                                await save( 'completed' );

                                emit( { type : 'step:finish', step : stepIndex, usage : response.usage, finishReason : response.finishReason, toolCalls : 0 } );

                                return false;
                            }, 
                            { kind : 'agent' } 
                        );

                        if( !stepContinue )
                        {
                            break;
                        }
                    }

                    if( status === 'running' && runStepCount >= this.#maxIterations && !finalText )
                    {
                        status = 'step_limit';
                        finalText = '';
                        await save( 'step_limit' );
                    }

                    return {
                        text          : finalText,
                        ...( output !== undefined ? { output } : {} ),
                        messages,
                        steps         : runStepCount,
                        spendUSD      : this.#spendTracker ? this.#spendTracker.totalSpendUSD : totalSpendUSD,
                        categorySpend : this.#spendTracker?.categorySpend,
                        threadId,
                        runId,
                        status,
                        ...( status === 'awaiting_input' && activeInterrupt ? { interrupt : activeInterrupt } : {} ),
                        ...( hasState ? { state : structuredClone( runState ) } : {} ),
                        traceId       : runSpan.traceId,
                        span          : runSpan
                    };
                }
                catch( err )
                {
                    if( runHooks.onError )
                    {
                        await runHooks.onError( { error : err, stage : 'run' }, makeHookCtx( runStepCount, runCtx ) );
                    }

                    if( err instanceof GuardrailTripwireError )
                    {
                        messages = messages.slice( 0, safeLength );
                        pendingToolCalls = [];
                        await save( 'blocked' );
                        throw err;
                    }

                    if( err instanceof CancelledError || signal.aborted )
                    {
                        await save( 'interrupted' );
                        throw err instanceof CancelledError 
                            ? err 
                            : new CancelledError( 'Agent execution cancelled', err );
                    }

                    await save( 'interrupted' );
                    throw err;
                }
            }, 
            {
                kind       : 'agent',
                attributes : {
                    'agent.id'       : agentId,
                    'agent.threadId' : threadId,
                    'agent.runId'    : runId
                }
            } 
        );
    }

    /**
     * One model call inside its own span (`model:generate`, or `model:stream` when streaming).
     * Streamed chunks go through `finalizeStream`, so tool-call JSON and structured output are
     * validated before any `tool:call` event is emitted.
     */
    async #callModel( args: {
        stepCtx: ExecutionContext
        stepIndex: number
        streaming: boolean
        streamToolArgs?: boolean
        signal: AbortSignal
        emit: AgentEmit
        messages: ChatMessage[]
        active: ActivePhaseState
        hooks: AgentHooks
        makeHookCtx: ( stepIndex: number, ctx: ExecutionContext ) => AgentHookContext
        applyPhase: ( spec: string | AgentPhaseConfig, stepIndex: number, emitEvent: boolean ) => void
        threadId: string
        agentId: string
        disableTools?: boolean
        outputSchema?: ModelRequest['outputSchema']
    } ): Promise<StepResponse>
    {
        const { stepCtx, stepIndex, streaming, streamToolArgs, signal, emit, messages, active, hooks, makeHookCtx, applyPhase, threadId, agentId, disableTools, outputSchema } = args;

        return stepCtx.withSpan( 
            streaming ? 'model:stream' : 'model:generate', 
            async ( modelSpan ) => 
            {
                const hookCtx = makeHookCtx( stepIndex, stepCtx );
                let request: ModelRequest = {
                    messages,
                    systemPrompt : active.instructions,
                    tools        : !disableTools && active.toolDefs.length > 0 ? active.toolDefs : undefined,
                    signal,
                    ...( toTraceparent( modelSpan ) ? { traceparent : toTraceparent( modelSpan ) } : {} ),
                    ...( outputSchema ? { outputSchema } : {} )
                };

                if( hooks.beforeModelCall )
                {
                    const pre = await hooks.beforeModelCall( { request, tools : active.tools }, hookCtx );

                    if( pre )
                    {
                        if( pre.phase !== undefined )
                        {
                            applyPhase( pre.phase, stepIndex, true );
                        }

                        if( pre.model !== undefined || pre.tools !== undefined || pre.allowedTools !== undefined || pre.deniedTools !== undefined || pre.instructions !== undefined )
                        {
                            applyPhase( {
                                model        : pre.model,
                                tools        : pre.tools,
                                allowedTools : pre.allowedTools,
                                deniedTools  : pre.deniedTools,
                                instructions : pre.instructions
                            }, stepIndex, true );
                        }

                        request = pre.request !== undefined
                            ? { ...pre.request, signal : pre.request.signal ?? signal }
                            : {
                                ...request,
                                systemPrompt : active.instructions,
                                tools        : !disableTools && active.toolDefs.length > 0 ? active.toolDefs : undefined
                            };
                    }
                }

                const invokeOnce = async (): Promise<StepResponse> =>
                {
                    const targetModel = active.model;
                    const ctxTracker = stepCtx.tracker;
                    const relatedHierarchy = Boolean(
                        ctxTracker
                        && this.#spendTracker
                        && ctxTracker !== this.#spendTracker
                        && ( ctxTracker.isDescendantOf( this.#spendTracker ) || this.#spendTracker.isDescendantOf( ctxTracker ) )
                    );
                    const extraBudgetTracker = ctxTracker && ctxTracker !== this.#spendTracker && !relatedHierarchy
                        ? ctxTracker
                        : undefined;

                    if( extraBudgetTracker )
                    {
                        extraBudgetTracker.assertModelCallAllowed( { provider : targetModel.provider, model : targetModel.model } );
                    }

                    const meteringTracker = relatedHierarchy && ctxTracker && this.#spendTracker
                        ? ( ctxTracker.isDescendantOf( this.#spendTracker ) ? ctxTracker : this.#spendTracker )
                        : ( this.#spendTracker ?? extraBudgetTracker );
                    const model = meteringTracker 
                        ? createMeteredModel( targetModel, {
                            tracker : meteringTracker,
                            getSpan : () => {return modelSpan;},
                            threadId,
                            agentId
                        } )
                        : targetModel;

                    const prevModelSpend = meteringTracker?.getCategorySpend( 'model' ) ?? 0;

                    applyModelCallAttributes( modelSpan, 
                        {
                            provider : targetModel.provider,
                            model    : targetModel.model,
                            request  : { temperature : request.temperature, maxTokens : request.maxTokens }
                        } );

                    captureContent( modelSpan, stepCtx.capture, GENAI_ATTR.INPUT_MESSAGES, 
                        request.systemPrompt ? [ { role : 'system', content : request.systemPrompt }, ...request.messages ] : request.messages );

                    let res: StepResponse;

                    if( streaming )
                    {
                        let content = '';
                        let reasoning = '';
                        let toolCalls: ToolCall[] | undefined;
                        let usage: ModelResponse['usage'] | undefined;
                        let finishReason: ModelResponse['finishReason'] | undefined;
                        let structured: unknown;
                        let providerMetadata: Record<string, unknown> | undefined;

                        const chunks = finalizeStream( model.stream( request ), { provider : model.provider, tools : request.tools, outputSchema : request.outputSchema } );
                        const startedToolCalls = new Map<number, { id : string, name : string, started : boolean }>();

                        for await ( const chunk of chunks )
                        {
                            this.#assertNotAborted( signal );

                            if( chunk.deltaContent )
                            {
                                content += chunk.deltaContent;
                                emit( { type : 'text:delta', step : stepIndex, delta : chunk.deltaContent } );
                            }

                            if( chunk.deltaReasoningContent )
                            {
                                reasoning += chunk.deltaReasoningContent;
                                emit( { type : 'reasoning:delta', step : stepIndex, delta : chunk.deltaReasoningContent } );
                            }

                            if( streamToolArgs && chunk.deltaToolCall )
                            {
                                const d = chunk.deltaToolCall;
                                let entry = startedToolCalls.get( d.index );

                                if( !entry )
                                {
                                    entry = {
                                        id      : d.id ?? `tc_${stepIndex}_${d.index}`,
                                        name    : d.name ?? '',
                                        started : false
                                    };
                                    startedToolCalls.set( d.index, entry );
                                }
                                else
                                {
                                    if( d.id ){entry.id = d.id;}

                                    if( d.name ){entry.name = d.name;}
                                }

                                if( !entry.started && entry.name )
                                {
                                    entry.started = true;
                                    emit( { type : 'tool:call_start', step : stepIndex, index : d.index, toolCallId : entry.id, name : entry.name } );
                                }

                                if( d.arguments )
                                {
                                    emit( { type : 'tool:call_delta', step : stepIndex, index : d.index, toolCallId : entry.id, name : entry.name, delta : d.arguments } );
                                }
                            }

                            toolCalls = chunk.toolCalls && chunk.toolCalls.length > 0 ? chunk.toolCalls : toolCalls;
                            usage = chunk.usage ?? usage;
                            finishReason = chunk.finishReason ?? finishReason;
                            structured = chunk.structured ?? structured;

                            if( chunk.providerMetadata !== undefined )
                            {
                                providerMetadata = chunk.providerMetadata;
                            }
                        }

                        if( streamToolArgs && startedToolCalls.size > 0 )
                        {
                            for( const [ index, entry ] of [ ...startedToolCalls.entries() ].sort( ( a, b ) => {return a[ 0 ] - b[ 0 ];} ) )
                            {
                                if( entry.started )
                                {
                                    emit( { type : 'tool:call_end', step : stepIndex, index, toolCallId : entry.id, name : entry.name } );
                                }
                            }
                        }

                        res = {
                            content,
                            toolCalls,
                            usage,
                            finishReason,
                            structured,
                            spendDeltaUSD : 0,
                            ...( reasoning ? { reasoningContent : reasoning } : {} ),
                            ...( providerMetadata !== undefined ? { providerMetadata } : {} )
                        };
                    }
                    else
                    {
                        const resp = await model.generate( request );

                        res = {
                            content       : resp.content,
                            toolCalls     : resp.toolCalls,
                            usage         : resp.usage,
                            finishReason  : resp.finishReason,
                            structured    : resp.structured,
                            spendDeltaUSD : 0,
                            ...( resp.reasoningContent !== undefined ? { reasoningContent : resp.reasoningContent } : {} ),
                            ...( resp.providerMetadata !== undefined ? { providerMetadata : resp.providerMetadata } : {} )
                        };
                    }

                    applyModelCallAttributes( modelSpan, 
                        {
                            provider : targetModel.provider,
                            model    : targetModel.model,
                            request  : { temperature : request.temperature, maxTokens : request.maxTokens },
                            response : { finishReason : res.finishReason, usage : res.usage }
                        } );

                    captureContent( modelSpan, stepCtx.capture, GENAI_ATTR.OUTPUT_MESSAGES, 
                        [ { role : 'assistant', content : res.content, toolCalls : res.toolCalls } ], res.finishReason );

                    if( res.usage )
                    {
                        modelSpan.addMetrics( {
                            promptTokens     : res.usage.promptTokens,
                            completionTokens : res.usage.completionTokens,
                            totalTokens      : res.usage.totalTokens
                        } );

                        if( this.#spendTracker && extraBudgetTracker )
                        {
                            extraBudgetTracker.record( targetModel.model, res.usage, {
                                provider : targetModel.provider,
                                threadId,
                                agentId
                            } );
                        }
                    }

                    if( meteringTracker )
                    {
                        res.spendDeltaUSD = Math.max( 0, meteringTracker.getCategorySpend( 'model' ) - prevModelSpend );
                    }

                    return res;
                };

                let response: StepResponse;

                try
                {
                    response = await invokeOnce();
                }
                catch( err: unknown )
                {
                    if( err instanceof CancelledError || signal.aborted || !hooks.onError )
                    {
                        throw err;
                    }

                    const recovery = await hooks.onError( { error : err, stage : 'model' }, makeHookCtx( stepIndex, stepCtx ) );

                    if( !recovery?.recoveryModel && !recovery?.recoveryPhase )
                    {
                        throw err;
                    }

                    if( recovery.recoveryPhase !== undefined )
                    {
                        applyPhase( recovery.recoveryPhase, stepIndex, true );
                    }

                    if( recovery.recoveryModel !== undefined )
                    {
                        applyPhase( { model : recovery.recoveryModel }, stepIndex, true );
                    }

                    request = {
                        ...request,
                        systemPrompt : active.instructions,
                        tools        : !disableTools && active.toolDefs.length > 0 ? active.toolDefs : undefined
                    };

                    response = await invokeOnce();
                }

                if( hooks.afterModelCall )
                {
                    const post = await hooks.afterModelCall(
                        {
                            request,
                            content          : response.content,
                            toolCalls        : response.toolCalls,
                            reasoningContent : response.reasoningContent,
                            usage            : response.usage,
                            finishReason     : response.finishReason,
                            structured       : response.structured
                        },
                        makeHookCtx( stepIndex, stepCtx )
                    );

                    if( post )
                    {
                        if( post.content !== undefined ){response.content = post.content;}

                        if( post.toolCalls !== undefined ){response.toolCalls = post.toolCalls;}

                        if( post.reasoningContent !== undefined ){response.reasoningContent = post.reasoningContent;}
                    }
                }

                return response;
            }, 
            { kind : 'model' } 
        );
    }

    /** Re-validates the model's `structured` value so a custom model cannot bypass the schema. */
    #assertValidOutput( value: unknown, schema: ModelRequest['outputSchema'] = this.#outputSchema ): void
    {
        const result = validateSchema( toJsonSchema( schema ), value, 'relaxed' );

        if( !result.success )
        {
            const detail = ( result.errors ?? [] ).map( ( err ) => {return `${err.path || '(root)'}: ${err.error}`;} ).join( '; ' );

            throw new InvalidInputError( `Agent output failed schema validation: ${detail}`, { errors : result.errors, value } );
        }
    }

    #assertNotAborted( signal?: AbortSignal ): void
    {
        if( signal?.aborted )
        {
            throw new CancelledError( 'Agent execution cancelled', signal.reason );
        }
    }

    /**
     * Runs tool calls with at most `toolConcurrency` in flight. Results are committed in
     * model-call order; the first `CancelledError` / `BudgetRefusedError` aborts siblings and is rethrown.
     */
    async #executeTools( 
        calls: PendingToolCall[], 
        active: ActivePhaseState, 
        runCtx: ExecutionContext,
        signal: AbortSignal,
        scope: RunScope,
        stepIndex: number,
        hooks: AgentHooks,
        makeHookCtx: ( stepIndex: number, ctx: ExecutionContext ) => AgentHookContext,
        applyPhase: ( spec: string | AgentPhaseConfig, stepIndex: number, emitEvent: boolean ) => void,
        emit: AgentEmit,
        stateApi: {
            getState     : () => Readonly<Record<string, unknown>>
            setState     : ( next: Record<string, unknown> ) => void
            patchState   : ( patch: readonly JsonPatchOp[] ) => void
            emitActivity : ( activity: AgentActivity ) => void
        },
        commit: ( tc: PendingToolCall, outcome: ToolOutcome ) => Promise<void>
    ): Promise<void>
    {
        await runOrdered( calls, {
            limit   : active.toolConcurrency,
            signal,
            barrier : ( tc ) => {return active.toolMap.get( tc.name )?.parallelSafe === false;},
            run     : ( tc, _index, batchSignal ) => {return this.#runOneTool( tc, active, runCtx, batchSignal, scope, stepIndex, hooks, makeHookCtx, applyPhase, emit, stateApi );},
            commit  : ( tc, outcome ) => {return commit( tc, outcome );}
        } );
    }

    /** Turns a guardrail verdict into a thrown tripwire; input / output denies and `tripwire` denies always trip. */
    #enforce( stage: GuardrailStage, verdict: GuardrailVerdict ): void
    {
        if( !verdict.allow )
        {
            throw new GuardrailTripwireError( stage, verdict.reason );
        }
    }

    async #runOneTool( 
        tc: PendingToolCall, 
        active: ActivePhaseState, 
        runCtx: ExecutionContext,
        signal: AbortSignal,
        scope: RunScope,
        stepIndex: number,
        hooks: AgentHooks,
        makeHookCtx: ( stepIndex: number, ctx: ExecutionContext ) => AgentHookContext,
        applyPhase: ( spec: string | AgentPhaseConfig, stepIndex: number, emitEvent: boolean ) => void,
        emit: AgentEmit,
        stateApi: {
            getState     : () => Readonly<Record<string, unknown>>
            setState     : ( next: Record<string, unknown> ) => void
            patchState   : ( patch: readonly JsonPatchOp[] ) => void
            emitActivity : ( activity: AgentActivity ) => void
        }
    ): Promise<ToolOutcome>
    {
        const tool = active.toolMap.get( tc.name );

        if( !tool )
        {
            return { content : `Error: Tool '${tc.name}' not found`, isError : true };
        }

        const hookCtx = makeHookCtx( stepIndex, runCtx );
        let effectiveArgs = tc.arguments;
        let skipOutcome: ToolOutcome | undefined;

        if( hooks.beforeToolCall )
        {
            const preHook = await hooks.beforeToolCall( { id : tc.id, name : tc.name, arguments : effectiveArgs }, hookCtx );

            if( preHook?.arguments !== undefined )
            {
                effectiveArgs = preHook.arguments;
            }

            if( preHook?.skip )
            {
                if( isToolOutput( preHook.result ) )
                {
                    skipOutcome = {
                        content     : preHook.result.text,
                        attachments : preHook.result.attachments,
                        isError     : preHook.isError ?? preHook.result.isError ?? false
                    };
                }
                else
                {
                    skipOutcome = {
                        content : stringifyToolResult( preHook.result ),
                        isError : preHook.isError ?? false
                    };
                }
            }
        }

        const guardCtx = { ...scope, context : runCtx, signal };
        const pre = await runGuardrails( 'toolCall', this.#guardrails.toolCall, { id : tc.id, name : tc.name, arguments : effectiveArgs }, guardCtx );

        if( !pre.allow )
        {
            return this.#blockedTool( 'toolCall', pre );
        }

        let outcome: ToolOutcome;

        if( skipOutcome )
        {
            outcome = skipOutcome;
        }
        else
        {
            try
            {
                this.#assertNotAborted( signal );

                const reportProgress = ( progress: ToolProgressEvent ): void =>
                {
                    emit( {
                        type       : 'tool:progress',
                        step       : stepIndex,
                        toolCallId : tc.id,
                        name       : tc.name,
                        progress
                    } );
                };

                const res = await runCtx.withSpan( 
                    `tool:run:${tc.name}`, 
                    async ( toolSpan, toolCtx ) => 
                    {
                        toolSpan.setAttribute( 'tool.name', tc.name );
                        applyToolAttributes( toolSpan, { name : tc.name, callId : tc.id } );

                        return await tool.run( effectiveArgs, toolCtx, {
                            signal,
                            reportProgress,
                            getState     : stateApi.getState,
                            setState     : stateApi.setState,
                            patchState   : stateApi.patchState,
                            emitActivity : stateApi.emitActivity
                        } );
                    }, 
                    {
                        kind       : 'tool',
                        attributes : { 'tool.name' : tc.name }
                    } 
                );

                if( isToolOutput( res ) )
                {
                    outcome = {
                        content     : res.text,
                        attachments : res.attachments,
                        isError     : res.isError ?? false
                    };
                }
                else
                {
                    outcome = { content : stringifyToolResult( res ), isError : false };
                }
            }
            catch( err: unknown )
            {
                if( hooks.onError && !( err instanceof CancelledError ) && !( err instanceof BudgetRefusedError ) )
                {
                    const recovery = await hooks.onError( { error : err, stage : 'tool', toolCall : { id : tc.id, name : tc.name, arguments : effectiveArgs } }, hookCtx );

                    if( recovery?.fallbackToolResult )
                    {
                        outcome = {
                            content     : recovery.fallbackToolResult.content,
                            attachments : recovery.fallbackToolResult.attachments,
                            isError     : recovery.fallbackToolResult.isError ?? true
                        };
                    }
                    else
                    {
                        outcome = { content : classifyToolError( err ), isError : true };
                    }
                }
                else
                {
                    outcome = { content : classifyToolError( err ), isError : true };
                }
            }
        }

        let nextPhase: string | AgentPhaseConfig | undefined;

        if( hooks.afterToolCall )
        {
            const postHook = await hooks.afterToolCall(
                {
                    id          : tc.id,
                    name        : tc.name,
                    arguments   : effectiveArgs,
                    content     : outcome.content,
                    attachments : outcome.attachments,
                    isError     : outcome.isError
                },
                hookCtx
            );

            if( postHook )
            {
                if( postHook.content !== undefined ){outcome.content = postHook.content;}

                if( postHook.attachments !== undefined ){outcome.attachments = postHook.attachments;}

                if( postHook.isError !== undefined ){outcome.isError = postHook.isError;}

                nextPhase = postHook.phase;
            }
        }

        if( this.#artifactOffload )
        {
            const offloaded = await offloadToolOutput(
                {
                    content    : outcome.content,
                    threadId   : scope.threadId,
                    runId      : scope.runId,
                    toolCallId : tc.id,
                    toolName   : tc.name,
                    context    : runCtx
                },
                this.#artifactOffload
            );

            if( offloaded.offloaded && offloaded.artifactPath )
            {
                outcome.content = offloaded.content;
                outcome.artifactPath = offloaded.artifactPath;
                emit( {
                    type          : 'tool:offload',
                    step          : stepIndex,
                    toolCallId    : tc.id,
                    name          : tc.name,
                    artifactPath  : offloaded.artifactPath,
                    originalChars : offloaded.originalChars,
                    inlineChars   : offloaded.inlineChars
                } );
            }
        }

        const post = await runGuardrails( 'toolResult', this.#guardrails.toolResult, { id : tc.id, name : tc.name, arguments : effectiveArgs, result : outcome.content }, guardCtx );

        if( !post.allow )
        {
            return this.#blockedTool( 'toolResult', post );
        }

        if( nextPhase !== undefined )
        {
            applyPhase( nextPhase, stepIndex, true );
        }

        return outcome;
    }

    /** A non-tripwire deny is model-visible; a tripwire deny ends the run. */
    #blockedTool( stage: GuardrailStage, verdict: Extract<GuardrailVerdict, { allow: false }> ): ToolOutcome
    {
        if( verdict.tripwire )
        {
            throw new GuardrailTripwireError( stage, verdict.reason );
        }

        return { content : `Error: blocked by guardrail: ${verdict.reason}`, isError : true };
    }
}
