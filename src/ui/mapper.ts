import { AIError } from '../core/error.js';
import type { AgentEvent } from '../agent/events.js';
import type { SwarmEvent } from '../swarm/types.js';
import type { ToUIEventsOptions, UIEvent, UIWireFormat } from './types.js';

function newId( prefix: string ): string
{
    if( typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' )
    {
        return `${prefix}_${crypto.randomUUID()}`;
    }

    return `${prefix}_${Date.now()}_${Math.random().toString( 36 ).slice( 2, 10 )}`;
}

export async function* toUIEvents(
    events: AsyncIterable<AgentEvent>,
    options: ToUIEventsOptions = {}
): AsyncGenerator<UIEvent, void>
{
    const threadId = options.threadId ?? newId( 'thread' );
    const runId = options.runId ?? newId( 'run' );
    let activeMessageId: string | undefined;
    let activeReasoningId: string | undefined;
    let currentStep = 0;
    const streamedToolIds = new Set<string>();
    const openToolIds = new Map<string, { name : string, step : number }>();
    let ended = false;

    const closeMessage = function* (): Generator<UIEvent>
    {
        if( activeMessageId )
        {
            yield { type : 'message:end', messageId : activeMessageId };
            activeMessageId = undefined;
        }
    };

    const closeReasoning = function* (): Generator<UIEvent>
    {
        if( activeReasoningId )
        {
            yield { type : 'reasoning:end', messageId : activeReasoningId };
            activeReasoningId = undefined;
        }
    };

    yield { type : 'run:start', threadId, runId };

    if( options.initialMessages && options.initialMessages.length > 0 )
    {
        yield { type : 'messages:snapshot', messages : structuredClone( options.initialMessages ) };
    }

    if( options.initialState && Object.keys( options.initialState ).length > 0 )
    {
        yield { type : 'state:snapshot', state : structuredClone( options.initialState ) };
    }

    try
    {
        for await ( const event of events )
        {
            if( event.type === 'step:start' )
            {
                currentStep = event.step;
                yield { type : 'step:start', step : event.step };
            }
            else if( event.type === 'phase:change' )
            {
                yield event;
            }
            else if( event.type === 'reasoning:delta' )
            {
                if( !activeReasoningId )
                {
                    activeReasoningId = `reason_${runId}_${event.step}`;
                    yield { type : 'reasoning:start', messageId : activeReasoningId };
                }

                yield { type : 'reasoning:delta', messageId : activeReasoningId, delta : event.delta };
            }
            else if( event.type === 'text:delta' )
            {
                yield* closeReasoning();

                if( !activeMessageId )
                {
                    activeMessageId = `msg_${runId}_${event.step}`;
                    yield { type : 'message:start', messageId : activeMessageId, role : 'assistant' };
                }

                yield { type : 'message:delta', messageId : activeMessageId, delta : event.delta };
            }
            else if( event.type === 'tool:call_start' )
            {
                yield* closeReasoning();
                yield* closeMessage();
                streamedToolIds.add( event.toolCallId );
                openToolIds.set( event.toolCallId, { name : event.name, step : event.step } );
                yield { type : 'tool:start', toolCallId : event.toolCallId, name : event.name, step : event.step };
            }
            else if( event.type === 'tool:call_delta' )
            {
                yield {
                    type       : 'tool:args_delta',
                    toolCallId : event.toolCallId,
                    name       : event.name,
                    delta      : event.delta,
                    step       : event.step
                };
            }
            else if( event.type === 'tool:call_end' )
            {
                openToolIds.delete( event.toolCallId );
                yield { type : 'tool:end', toolCallId : event.toolCallId, name : event.name, step : event.step };
            }
            else if( event.type === 'tool:call' )
            {
                if( !streamedToolIds.has( event.toolCall.id ) )
                {
                    yield* closeReasoning();
                    yield* closeMessage();
                    yield { type : 'tool:start', toolCallId : event.toolCall.id, name : event.toolCall.name, step : event.step };
                    yield {
                        type       : 'tool:args_delta',
                        toolCallId : event.toolCall.id,
                        name       : event.toolCall.name,
                        delta      : JSON.stringify( event.toolCall.arguments ),
                        step       : event.step
                    };
                    yield { type : 'tool:end', toolCallId : event.toolCall.id, name : event.toolCall.name, step : event.step };
                }
            }
            else if( event.type === 'tool:progress' )
            {
                yield event;
            }
            else if( event.type === 'tool:offload' )
            {
                yield event;
            }
            else if( event.type === 'tool:result' )
            {
                yield event;
            }
            else if( event.type === 'state:snapshot' )
            {
                yield event;
            }
            else if( event.type === 'state:delta' )
            {
                yield event;
            }
            else if( event.type === 'activity:snapshot' )
            {
                yield event;
            }
            else if( event.type === 'activity:delta' )
            {
                yield event;
            }
            else if( event.type === 'agent:interrupt' )
            {
                yield* closeReasoning();
                yield* closeMessage();
                yield { type : 'run:interrupt', threadId, runId, interrupt : event.interrupt };
                ended = true;
            }
            else if( event.type === 'agent:steer' )
            {
                yield { type : 'run:steer', step : event.step, message : event.message };
            }
            else if( event.type === 'step:finish' )
            {
                yield* closeReasoning();
                yield* closeMessage();
                yield {
                    type      : 'step:finish',
                    step      : event.step,
                    toolCalls : event.toolCalls,
                    ...( event.finishReason !== undefined ? { finishReason : event.finishReason } : {} )
                };
            }
            else if( event.type === 'finish' )
            {
                yield* closeReasoning();
                yield* closeMessage();

                if( event.result.status === 'awaiting_input' && event.result.interrupt )
                {
                    if( !ended )
                    {
                        yield {
                            type      : 'run:interrupt',
                            threadId  : event.result.threadId ?? threadId,
                            runId     : event.result.runId ?? runId,
                            interrupt : event.result.interrupt
                        };
                    }
                }
                else
                {
                    yield {
                        type     : 'run:finish',
                        threadId : event.result.threadId ?? threadId,
                        runId    : event.result.runId ?? runId,
                        status   : event.result.status ?? 'completed',
                        result   : event.result
                    };
                }

                ended = true;
            }
        }

        if( !ended )
        {
            yield* closeReasoning();
            yield* closeMessage();

            for( const [ toolCallId, info ] of openToolIds )
            {
                yield { type : 'tool:end', toolCallId, name : info.name, step : info.step };
            }

            yield { type : 'run:finish', threadId, runId, status : 'completed' };
        }
    }
    catch( err: unknown )
    {
        yield* closeReasoning();
        yield* closeMessage();

        for( const [ toolCallId, info ] of openToolIds )
        {
            yield { type : 'tool:end', toolCallId, name : info.name, step : info.step };
        }

        yield {
            type    : 'run:error',
            threadId,
            runId,
            message : err instanceof Error ? err.message : String( err ),
            ...( err instanceof AIError ? { code : err.code } : {} )
        };
    }

    void currentStep;
}

export function formatWireEvent(
    event: UIEvent,
    format: UIWireFormat = 'ui'
): Record<string, unknown>
{
    if( format === 'ui' )
    {
        return event as unknown as Record<string, unknown>;
    }

    switch ( event.type )
    {
        case 'run:start':
            return { type : 'RUN_STARTED', threadId : event.threadId, runId : event.runId };
        case 'run:finish':
            return { type : 'RUN_FINISHED', threadId : event.threadId, runId : event.runId, result : event.result };
        case 'run:interrupt':
            return {
                type      : 'RUN_FINISHED',
                threadId  : event.threadId,
                runId     : event.runId,
                outcome   : 'interrupt',
                interrupt : event.interrupt
            };
        case 'run:error':
            return { type : 'RUN_ERROR', message : event.message, ...( event.code !== undefined ? { code : event.code } : {} ) };
        case 'step:start':
            return { type : 'STEP_STARTED', stepName : `step:${event.step}` };
        case 'step:finish':
            return { type : 'STEP_FINISHED', stepName : `step:${event.step}` };
        case 'message:start':
            return { type : 'TEXT_MESSAGE_START', messageId : event.messageId, role : event.role };
        case 'message:delta':
            return { type : 'TEXT_MESSAGE_CONTENT', messageId : event.messageId, delta : event.delta };
        case 'message:end':
            return { type : 'TEXT_MESSAGE_END', messageId : event.messageId };
        case 'reasoning:start':
            return { type : 'REASONING_START', messageId : event.messageId };
        case 'reasoning:delta':
            return { type : 'REASONING_MESSAGE_CONTENT', messageId : event.messageId, delta : event.delta };
        case 'reasoning:end':
            return { type : 'REASONING_END', messageId : event.messageId };
        case 'tool:start':
            return { type : 'TOOL_CALL_START', toolCallId : event.toolCallId, toolCallName : event.name };
        case 'tool:args_delta':
            return { type : 'TOOL_CALL_ARGS', toolCallId : event.toolCallId, delta : event.delta };
        case 'tool:end':
            return { type : 'TOOL_CALL_END', toolCallId : event.toolCallId };
        case 'tool:result':
            return {
                type       : 'TOOL_CALL_RESULT',
                toolCallId : event.toolCallId,
                content    : event.content,
                role       : 'tool'
            };
        case 'state:snapshot':
            return { type : 'STATE_SNAPSHOT', snapshot : event.state };
        case 'state:delta':
            return { type : 'STATE_DELTA', delta : event.delta };
        case 'messages:snapshot':
            return { type : 'MESSAGES_SNAPSHOT', messages : event.messages };
        case 'activity:snapshot':
            return { type : 'ACTIVITY_SNAPSHOT', messageId : event.id, activityType : event.kind, content : event.content };
        case 'activity:delta':
            return { type : 'ACTIVITY_DELTA', messageId : event.id, activityType : event.kind, patch : event.delta };
        default:
            return { type : 'CUSTOM', name : event.type, value : event };
    }
}

export function swarmEventToUIEvent( event: SwarmEvent ): UIEvent | null
{
    if( event.type === 'worker:spawned' )
    {
        return {
            type    : 'activity:snapshot',
            id      : `swarm:worker:${event.name}`,
            kind    : 'swarm_worker',
            content : {
                name     : event.name,
                threadId : event.threadId,
                state    : 'waiting',
                model    : event.model,
                ...( event.forkedFrom !== undefined ? { forkedFrom : event.forkedFrom } : {} )
            }
        };
    }

    if( event.type === 'worker:state' )
    {
        return {
            type    : 'activity:snapshot',
            id      : `swarm:worker:${event.name}`,
            kind    : 'swarm_worker',
            content : { name : event.name, state : event.to, previousState : event.from }
        };
    }

    if( event.type === 'worker:model_changed' )
    {
        return {
            type    : 'activity:snapshot',
            id      : `swarm:worker:${event.name}`,
            kind    : 'swarm_worker',
            content : {
                name      : event.name,
                model     : event.toModel,
                fromModel : event.fromModel,
                ...( event.reason !== undefined ? { reason : event.reason } : {} )
            }
        };
    }

    if( event.type === 'worker:blocked' )
    {
        return {
            type    : 'activity:snapshot',
            id      : `swarm:worker:${event.name}`,
            kind    : 'swarm_worker',
            content : {
                name  : event.name,
                state : 'blocked',
                error : event.error instanceof Error ? event.error.message : String( event.error )
            }
        };
    }

    if( event.type === 'worker:killed' )
    {
        return {
            type    : 'activity:snapshot',
            id      : `swarm:worker:${event.name}`,
            kind    : 'swarm_worker',
            content : { name : event.name, state : 'killed' }
        };
    }

    return null;
}
