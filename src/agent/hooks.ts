import type { LanguageModel } from '../core/protocol.js';
import type { ChatMessage, MessageAttachment, ModelRequest, ModelResponse, ToolCall } from '../core/types.js';
import type { JsonPatchOp } from '../core/json-patch.js';
import type { ExecutionContext } from './context.js';
import type { AgentActivity, Tool } from './tool.js';

export interface AgentPhaseConfig
{
    name?            : string
    model?           : LanguageModel
    instructions?    : string
    tools?           : Tool[]
    allowedTools?    : string[]
    deniedTools?     : string[]
    toolConcurrency? : number
    outputSchema?    : ModelRequest['outputSchema'] | null
}

export interface AgentHookContext
{
    threadId      : string
    runId         : string
    agentId       : string
    step          : number
    phase?        : string
    model         : LanguageModel
    context       : ExecutionContext
    signal        : AbortSignal
    messages      : readonly ChatMessage[]
    getState?     : () => Readonly<Record<string, unknown>>
    setState?     : ( next: Record<string, unknown> ) => void
    patchState?   : ( patch: readonly JsonPatchOp[] ) => void
    emitActivity? : ( activity: AgentActivity ) => void
}

export interface BeforeModelCallInput
{
    request : ModelRequest
    tools   : readonly Tool[]
}

export interface BeforeModelCallResult
{
    request?      : ModelRequest
    model?        : LanguageModel
    tools?        : Tool[]
    allowedTools? : string[]
    deniedTools?  : string[]
    instructions? : string
    phase?        : string | AgentPhaseConfig
}

export interface AfterModelCallInput
{
    request          : ModelRequest
    content          : string
    toolCalls?       : ToolCall[]
    reasoningContent? : string
    usage?           : ModelResponse['usage']
    finishReason?    : ModelResponse['finishReason']
    structured?      : unknown
}

export interface AfterModelCallResult
{
    content?          : string
    toolCalls?        : ToolCall[]
    reasoningContent? : string
}

export interface BeforeToolCallInput
{
    id        : string
    name      : string
    arguments : Record<string, unknown>
}

export interface BeforeToolCallResult
{
    arguments? : Record<string, unknown>
    skip?      : boolean
    result?    : unknown
    isError?   : boolean
}

export interface AfterToolCallInput
{
    id           : string
    name         : string
    arguments    : Record<string, unknown>
    content      : string
    attachments? : MessageAttachment[]
    isError      : boolean
}

export interface AfterToolCallResult
{
    content?     : string
    attachments? : MessageAttachment[]
    isError?     : boolean
    phase?       : string | AgentPhaseConfig
}

export interface OnCompactInput
{
    originalMessages      : number
    messages              : ChatMessage[]
    estimatedTokensBefore : number
    estimatedTokensAfter  : number
    preservedPrefixCount  : number
}

export interface OnCompactResult
{
    messages? : ChatMessage[]
}

export interface OnErrorInput
{
    error     : unknown
    stage     : 'model' | 'tool' | 'run'
    toolCall? : BeforeToolCallInput
}

export interface OnErrorResult
{
    handled?            : boolean
    recoveryModel?      : LanguageModel
    recoveryPhase?      : string | AgentPhaseConfig
    fallbackToolResult? : { content : string, attachments? : MessageAttachment[], isError? : boolean }
}

export interface AgentHooks
{
    beforeModelCall? : ( input: BeforeModelCallInput, hookCtx: AgentHookContext ) => Promise<BeforeModelCallResult | void> | BeforeModelCallResult | void
    afterModelCall?  : ( input: AfterModelCallInput, hookCtx: AgentHookContext ) => Promise<AfterModelCallResult | void> | AfterModelCallResult | void
    beforeToolCall?  : ( input: BeforeToolCallInput, hookCtx: AgentHookContext ) => Promise<BeforeToolCallResult | void> | BeforeToolCallResult | void
    afterToolCall?   : ( input: AfterToolCallInput, hookCtx: AgentHookContext ) => Promise<AfterToolCallResult | void> | AfterToolCallResult | void
    onCompact?       : ( input: OnCompactInput, hookCtx: AgentHookContext ) => Promise<OnCompactResult | void> | OnCompactResult | void
    onError?         : ( input: OnErrorInput, hookCtx: AgentHookContext ) => Promise<OnErrorResult | void> | OnErrorResult | void
}

function flattenHooks( items: Array<AgentHooks | AgentHooks[] | undefined> ): AgentHooks[]
{
    const out: AgentHooks[] = [];

    for( const item of items )
    {
        if( !item ){continue;}

        if( Array.isArray( item ) )
        {
            for( const h of item )
            {
                if( h ){out.push( h );}
            }
        }
        else
        {
            out.push( item );
        }
    }

    return out;
}

export function composeHooks( ...hooks: Array<AgentHooks | AgentHooks[] | undefined> ): AgentHooks
{
    const list = flattenHooks( hooks );

    if( list.length === 0 )
    {
        return {};
    }

    return {
        async beforeModelCall( input, hookCtx )
        {
            let request = input.request;
            let tools = input.tools;
            let merged: BeforeModelCallResult | undefined;

            for( const hook of list )
            {
                if( !hook.beforeModelCall ){continue;}

                const res = await hook.beforeModelCall( { request, tools }, hookCtx );

                if( !res ){continue;}

                merged = { ...( merged ?? {} ), ...res };

                if( res.request !== undefined ){request = res.request;}

                if( res.tools !== undefined ){tools = res.tools;}
            }

            return merged;
        },

        async afterModelCall( input, hookCtx )
        {
            let current = input;
            let merged: AfterModelCallResult | undefined;

            for( const hook of list )
            {
                if( !hook.afterModelCall ){continue;}

                const res = await hook.afterModelCall( current, hookCtx );

                if( !res ){continue;}

                merged = { ...( merged ?? {} ), ...res };
                current = {
                    ...current,
                    ...( res.content !== undefined ? { content : res.content } : {} ),
                    ...( res.toolCalls !== undefined ? { toolCalls : res.toolCalls } : {} ),
                    ...( res.reasoningContent !== undefined ? { reasoningContent : res.reasoningContent } : {} )
                };
            }

            return merged;
        },

        async beforeToolCall( input, hookCtx )
        {
            let args = input.arguments;
            let merged: BeforeToolCallResult | undefined;

            for( const hook of list )
            {
                if( !hook.beforeToolCall ){continue;}

                const res = await hook.beforeToolCall( { ...input, arguments : args }, hookCtx );

                if( !res ){continue;}

                merged = { ...( merged ?? {} ), ...res };

                if( res.arguments !== undefined ){args = res.arguments;}

                if( res.skip ){return merged;}
            }

            return merged;
        },

        async afterToolCall( input, hookCtx )
        {
            let current = input;
            let merged: AfterToolCallResult | undefined;

            for( const hook of list )
            {
                if( !hook.afterToolCall ){continue;}

                const res = await hook.afterToolCall( current, hookCtx );

                if( !res ){continue;}

                merged = { ...( merged ?? {} ), ...res };
                current = {
                    ...current,
                    ...( res.content !== undefined ? { content : res.content } : {} ),
                    ...( res.attachments !== undefined ? { attachments : res.attachments } : {} ),
                    ...( res.isError !== undefined ? { isError : res.isError } : {} )
                };
            }

            return merged;
        },

        async onCompact( input, hookCtx )
        {
            let messages = input.messages;
            let changed = false;

            for( const hook of list )
            {
                if( !hook.onCompact ){continue;}

                const res = await hook.onCompact( { ...input, messages }, hookCtx );

                if( res?.messages !== undefined )
                {
                    messages = res.messages;
                    changed = true;
                }
            }

            return changed ? { messages } : undefined;
        },

        async onError( input, hookCtx )
        {
            for( const hook of list )
            {
                if( !hook.onError ){continue;}

                const res = await hook.onError( input, hookCtx );

                if( res && ( res.handled || res.recoveryModel || res.recoveryPhase || res.fallbackToolResult ) )
                {
                    return res;
                }
            }

            return undefined;
        }
    };
}
