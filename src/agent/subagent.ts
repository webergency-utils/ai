import type { JsonSchema } from '@webergency-utils/typechecker';
import { BudgetExceededError } from '../core/error.js';
import type { ChatMessage, MessageRole } from '../core/types.js';
import type { Agent, AgentResult } from './agent.js';
import { SimpleExecutionContext, type ExecutionContext } from './context.js';
import type { AgentEvent } from './events.js';
import { createTool, type Tool } from './tool.js';
import { SpendTracker } from '../spend/tracker.js';

const DEFAULT_SUBAGENT_PARAMETERS: JsonSchema | Record<string, unknown> =
    {
        type : 'object',
        properties :
            {
                task    : { type : 'string', description : 'Task for the subagent to complete' },
                context : { type : 'string', description : 'Optional additional context for the task' }
            },
        required : [ 'task' ]
    };

const DEFAULT_HANDOFF_PARAMETERS: JsonSchema | Record<string, unknown> =
    {
        type : 'object',
        properties :
            {
                task    : { type : 'string', description : 'Task to hand off to the target agent' },
                context : { type : 'string', description : 'Optional additional context for the handoff' },
                history :
                    {
                        type        : 'array',
                        description : 'Optional prior conversation messages to pass to the target agent',
                        items :
                            {
                                type : 'object',
                                properties :
                                    {
                                        role    : { type : 'string' },
                                        content : { type : 'string' }
                                    },
                                required : [ 'role', 'content' ]
                            }
                    }
            },
        required : [ 'task' ]
    };

export interface SubagentToolOptions
{
    name           : string
    description    : string
    parameters?    : JsonSchema | Record<string, unknown>
    inputMapper?   : ( args: Record<string, unknown>, context?: ExecutionContext ) => string | ChatMessage[]
    resultMapper?  : ( result: AgentResult ) => unknown
    maxBudgetUSD?  : number
    forwardEvents? : ( event: AgentEvent ) => void
}

export interface HandoffToolOptions
{
    name                : string
    description         : string
    passHistory?        : boolean
    maxHistoryMessages? : number
}

function newSubThreadId( name: string, parentThreadId?: string ): string
{
    const suffix = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}_${Math.random().toString( 36 ).slice( 2, 10 )}`;
    const prefix = parentThreadId ? `${parentThreadId}:sub:${name}` : `sub:${name}`;

    return `${prefix}:${suffix}`;
}

function defaultMapInput( args: Record<string, unknown> ): string
{
    const task = typeof args.task === 'string' ? args.task : JSON.stringify( args );

    if( typeof args.context === 'string' && args.context.length > 0 )
    {
        return `${task}\n\nContext:\n${args.context}`;
    }

    return task;
}

function defaultMapResult( result: AgentResult ): Record<string, unknown>
{
    return {
        text     : result.text,
        output   : result.output,
        steps    : result.steps,
        spendUSD : result.spendUSD,
        status   : result.status
    };
}

function isHandoffRole( role: string ): role is MessageRole
{
    return role === 'system' || role === 'user' || role === 'assistant';
}

async function runSubagent(
    agent: Agent,
    input: string | ChatMessage[],
    options: SubagentToolOptions,
    threadId: string,
    childCtx?: ExecutionContext,
    signal?: AbortSignal
): Promise<AgentResult>
{
    const runOptions =
        {
            threadId,
            agentId : options.name,
            ...( childCtx ? { context : childCtx } : {} ),
            ...( signal ? { signal } : {} )
        };

    if( options.forwardEvents )
    {
        let finished: AgentResult | undefined;

        for await ( const event of agent.runStream( input, runOptions ) )
        {
            options.forwardEvents( event );

            if( event.type === 'finish' )
            {
                finished = event.result;
            }
        }

        if( !finished )
        {
            throw new Error( `Subagent '${options.name}' stream ended without a finish event` );
        }

        return finished;
    }

    return await agent.run( input, runOptions );
}

export function createSubagentTool( agent: Agent, options: SubagentToolOptions ): Tool
{
    return createTool(
        {
            name        : options.name,
            description : options.description,
            parameters  : options.parameters ?? DEFAULT_SUBAGENT_PARAMETERS,
            execute     : async ( args: Record<string, unknown>, context?: ExecutionContext, runOpts?: { signal? : AbortSignal } ) =>
            {
                const input = options.inputMapper
                    ? options.inputMapper( args, context )
                    : defaultMapInput( args );
                const subThreadId = newSubThreadId( options.name, context?.threadId );
                const signal = runOpts?.signal;
                const budgetTracker = options.maxBudgetUSD !== undefined
                    ? ( context?.tracker
                        ? context.tracker.getThreadTracker( subThreadId, {
                            maxBudgetUSD    : options.maxBudgetUSD,
                            categoryBudgets : { model : options.maxBudgetUSD }
                        } )
                        : new SpendTracker( {
                            maxBudgetUSD    : options.maxBudgetUSD,
                            categoryBudgets : { model : options.maxBudgetUSD }
                        } ) )
                    : undefined;

                const executeChild = async ( childCtx?: ExecutionContext ): Promise<AgentResult> =>
                {
                    const result = await runSubagent( agent, input, options, subThreadId, childCtx, signal );
                    const invocationSpend = budgetTracker
                        ? ( budgetTracker.totalSpendUSD > 0 ? budgetTracker.totalSpendUSD : result.spendUSD )
                        : result.spendUSD;

                    if( options.maxBudgetUSD !== undefined && invocationSpend > options.maxBudgetUSD )
                    {
                        throw new BudgetExceededError( invocationSpend, options.maxBudgetUSD );
                    }

                    return result;
                };

                const result = context
                    ? await context.withSpan(
                        `subagent:${options.name}`,
                        async ( _span, spanCtx ) =>
                        {
                            const childCtx = spanCtx.child(
                                {
                                    threadId : subThreadId,
                                    agentId  : options.name,
                                    ...( budgetTracker ? { tracker : budgetTracker } : {} )
                                } );

                            return await executeChild( childCtx );
                        },
                        {
                            kind : 'agent',
                            attributes :
                                {
                                    'subagent.name'     : options.name,
                                    'subagent.threadId' : subThreadId
                                }
                        }
                    )
                    : await executeChild(
                        budgetTracker
                            ? new SimpleExecutionContext(
                                {
                                    threadId : subThreadId,
                                    agentId  : options.name,
                                    tracker  : budgetTracker
                                } )
                            : undefined
                    );

                return options.resultMapper
                    ? options.resultMapper( result )
                    : defaultMapResult( result );
            }
        } );
}

export function createHandoffTool( target: Agent, options: HandoffToolOptions ): Tool
{
    const passHistory = options.passHistory ?? true;
    const maxHistoryMessages = options.maxHistoryMessages;

    return createSubagentTool( target,
        {
            name        : options.name,
            description : options.description,
            parameters  : DEFAULT_HANDOFF_PARAMETERS,
            inputMapper : ( args ) =>
            {
                const taskContent = defaultMapInput( args );

                if( !passHistory || !Array.isArray( args.history ) || args.history.length === 0 )
                {
                    return taskContent;
                }

                const filtered: ChatMessage[] = [];

                for( const item of args.history )
                {
                    if( typeof item === 'object' && item !== null )
                    {
                        const candidate = item as { role? : unknown, content? : unknown };

                        if( typeof candidate.role === 'string' && typeof candidate.content === 'string' && isHandoffRole( candidate.role ) )
                        {
                            filtered.push(
                                {
                                    role    : candidate.role,
                                    content : candidate.content
                                } );
                        }
                    }
                }

                const capped = maxHistoryMessages !== undefined
                    ? filtered.slice( Math.max( 0, filtered.length - Math.max( 0, maxHistoryMessages ) ) )
                    : filtered;

                if( capped.length === 0 )
                {
                    return taskContent;
                }

                return [ ...capped, { role : 'user', content : taskContent } ];
            }
        } );
}
