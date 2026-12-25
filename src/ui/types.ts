import type { ChatMessage, MessageAttachment, ToolDefinition } from '../core/types.js';
import type { JsonPatchOp } from '../core/json-patch.js';
import type { AgentInterrupt, AgentRunStatus, CheckpointManager } from '../agent/checkpoint.js';
import type { AgentResult, ClientToolResultInput, ToolApprovalDecision } from '../agent/agent.js';
import type { AgentPhaseConfig } from '../agent/hooks.js';
import type { ToolProgressEvent } from '../agent/tool.js';

export type UIWireFormat = 'ui' | 'ag-ui';

export type UIEvent =
    | { type : 'run:start',         threadId : string, runId : string }
    | { type : 'run:finish',        threadId : string, runId : string, status : AgentRunStatus, result? : AgentResult }
    | { type : 'run:interrupt',     threadId : string, runId : string, interrupt : AgentInterrupt }
    | { type : 'run:steer',         step : number, message : ChatMessage }
    | { type : 'run:error',         threadId : string, runId : string, message : string, code? : string }
    | { type : 'step:start',        step : number }
    | { type : 'step:finish',       step : number, toolCalls : number, finishReason? : string }
    | { type : 'phase:change',      step : number, from? : string, to : string, model : string, provider : string, tools : string[] }
    | { type : 'message:start',     messageId : string, role : 'assistant' }
    | { type : 'message:delta',     messageId : string, delta : string }
    | { type : 'message:end',       messageId : string }
    | { type : 'reasoning:start',   messageId : string }
    | { type : 'reasoning:delta',   messageId : string, delta : string }
    | { type : 'reasoning:end',     messageId : string }
    | { type : 'tool:start',        toolCallId : string, name : string, step : number }
    | { type : 'tool:args_delta',   toolCallId : string, name : string, delta : string, step : number }
    | { type : 'tool:end',          toolCallId : string, name : string, step : number }
    | { type : 'tool:progress',     toolCallId : string, name : string, step : number, progress : ToolProgressEvent }
    | { type : 'tool:offload',      toolCallId : string, name : string, step : number, artifactPath : string, originalChars : number, inlineChars : number }
    | { type : 'tool:result',       toolCallId : string, name : string, step : number, content : string, isError : boolean, attachments? : MessageAttachment[], artifactPath? : string }
    | { type : 'state:snapshot',    state : Record<string, unknown> }
    | { type : 'state:delta',       delta : JsonPatchOp[] }
    | { type : 'messages:snapshot', messages : ChatMessage[] }
    | { type : 'activity:snapshot', id : string, kind : string, content : Record<string, unknown> }
    | { type : 'activity:delta',    id : string, kind : string, delta : JsonPatchOp[] };

export interface ToUIEventsOptions
{
    threadId?        : string
    runId?           : string
    initialMessages? : ChatMessage[]
    initialState?    : Record<string, unknown>
}

export interface UIRunRequest
{
    threadId?    : string
    runId?       : string
    input?       : string | ChatMessage[]
    resume?      : boolean
    toolResults? : ClientToolResultInput[]
    approvals?   : ToolApprovalDecision[]
    clientTools? : ToolDefinition[]
    state?       : Record<string, unknown>
    phase?       : string | AgentPhaseConfig
    agentId?     : string
}

export interface UIHandlerOptions
{
    format?            : UIWireFormat
    checkpointManager? : CheckpointManager
    headers?           : Record<string, string>
    streamToolArgs?    : boolean
    onError?           : ( error: unknown ) => { message : string, code? : string }
}
