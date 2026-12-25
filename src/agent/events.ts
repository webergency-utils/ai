import type { ChatMessage, MessageAttachment, ToolCall, UsageMetrics, ModelResponse } from '../core/types.js';
import type { JsonPatchOp } from '../core/json-patch.js';
import type { AgentResult } from './agent.js';
import type { AgentInterrupt } from './checkpoint.js';
import type { ToolProgressEvent } from './tool.js';

/**
 * Events emitted by `Agent.runStream()`. Per model step the order is deterministic:
 * `step:start`, any `text:delta` / `reasoning:delta`, optional `tool:call_start` / `tool:call_delta` /
 * `tool:call_end` (when `streamToolArgs` is enabled), one `tool:call` per assembled call,
 * optional `tool:progress` / `tool:offload`, one `tool:result` per call in model-call order,
 * `step:finish`. The run ends with `finish`.
 */
export type AgentEvent =
    | { type : 'step:start',        step : number }
    | { type : 'phase:change',      step : number, from? : string, to : string, model : string, provider : string, tools : string[] }
    | { type : 'text:delta',        step : number, delta : string }
    | { type : 'reasoning:delta',   step : number, delta : string }
    | { type : 'tool:call_start',   step : number, index : number, toolCallId : string, name : string }
    | { type : 'tool:call_delta',   step : number, index : number, toolCallId : string, name : string, delta : string }
    | { type : 'tool:call_end',     step : number, index : number, toolCallId : string, name : string }
    | { type : 'tool:call',         step : number, toolCall : ToolCall }
    | { type : 'tool:progress',     step : number, toolCallId : string, name : string, progress : ToolProgressEvent }
    | { type : 'tool:offload',      step : number, toolCallId : string, name : string, artifactPath : string, originalChars : number, inlineChars : number }
    | { type : 'tool:result',       step : number, toolCallId : string, name : string, content : string, isError : boolean, attachments? : MessageAttachment[], artifactPath? : string }
    | { type : 'state:snapshot',    state : Record<string, unknown> }
    | { type : 'state:delta',       delta : JsonPatchOp[] }
    | { type : 'activity:snapshot', id : string, kind : string, content : Record<string, unknown> }
    | { type : 'activity:delta',    id : string, kind : string, delta : JsonPatchOp[] }
    | { type : 'agent:interrupt',   step : number, interrupt : AgentInterrupt }
    | { type : 'agent:steer',       step : number, message : ChatMessage }
    | { type : 'step:finish',       step : number, usage? : UsageMetrics, finishReason? : ModelResponse['finishReason'], toolCalls : number }
    | { type : 'agent:compact',     step : number, originalMessages : number, compactedMessages : number, estimatedTokensBefore : number, estimatedTokensAfter : number, preservedPrefixCount : number }
    | { type : 'finish',            result : AgentResult };

export type AgentEmit = ( event: AgentEvent ) => void;

/**
 * Unbounded single-consumer async queue. Items pushed before a failure are still
 * delivered; the failure is thrown after the queue drains, so no event is lost.
 */
export class EventChannel<T>
{
    readonly #queue : T[] = [];
    #wake?          : () => void;
    #closed         = false;
    #failure?       : { error : unknown };

    public push( item: T ): void
    {
        if( this.#closed ){throw new Error( 'EventChannel is closed' );}

        this.#queue.push( item );
        this.#notify();
    }

    public close(): void
    {
        this.#closed = true;
        this.#notify();
    }

    public fail( error: unknown ): void
    {
        this.#failure = { error };
        this.#closed = true;
        this.#notify();
    }

    public async next(): Promise<IteratorResult<T, undefined>>
    {
        for( ;; )
        {
            if( this.#queue.length > 0 )
            {
                return { done : false, value : this.#queue.shift() as T };
            }

            if( this.#failure ){throw this.#failure.error;}

            if( this.#closed ){return { done : true, value : undefined };}

            await new Promise<void>( ( resolve ) => {this.#wake = resolve;} );
        }
    }

    #notify(): void
    {
        const wake = this.#wake;

        this.#wake = undefined;
        wake?.();
    }
}
