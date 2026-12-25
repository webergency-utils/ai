import { BaseProviderAdapter } from './base.js';
import type { 
    MessageAttachment,
    ModelCapabilities,
    ModelConfig,
    ModelRequest,
    ModelResponse,
    ModelStreamChunk,
    ToolCall,
    UsageMetrics
} from '../core/types.js';
import { toJsonSchema } from '../core/schema.js';
import { resolveOutputMode, toGeminiSchema } from '../core/structured-output.js';
import { InvalidInputError, ProviderError } from '../core/error.js';
import { attachmentBase64 } from '../core/multimodal.js';
import { parseToolArguments } from '../core/tool-stream.js';
import { createStreamChunk, parseSSEStream } from '../core/stream.js';

const DEFAULT_API_REVISION = '2026-05-20';

interface RawInteractionItem
{
    id?        : string
    type?      : string
    call_id?   : string
    name?      : string
    text?      : string
    arguments? : unknown
    args?      : unknown
    summary?   : Array<{ text?: string }>
    outputs?   : RawInteractionItem[]
    content?   : RawInteractionItem[]
}

interface RawInteractionUsage
{
    total_input_tokens?   : number
    total_output_tokens?  : number
    total_thought_tokens? : number
    total_cached_tokens?  : number
    total_tokens?         : number
    [key: string]: unknown
}

interface RawInteractionResponse
{
    id?           : string
    model?        : string
    status?       : string
    service_tier? : string
    outputs?      : RawInteractionItem[]
    steps?        : RawInteractionItem[]
    usage?        : RawInteractionUsage
    error?        : {
        message? : string
        code?    : string
        status?  : number
    }
    [key: string]: unknown
}

interface RawInteractionStreamEvent
{
    type?           : string
    event_type?     : string
    interaction_id? : string
    index?          : number
    interaction?    : RawInteractionResponse
    step?           : RawInteractionItem
    delta?          : RawInteractionItem
    message?        : string
    status?         : number
    error?          : {
        message? : string
        code?    : string
        status?  : number
    }
    [key: string]: unknown
}

export type InteractionsHelperOptions = Pick<
    ModelRequest,
    'signal' | 'timeoutMs' | 'retry' | 'onAttempt' | 'traceparent'
>;

function formatInteractionAttachment( provider: string, attachment: MessageAttachment ): Record<string, unknown>
{
    const base64 = attachmentBase64( attachment );

    if( base64 !== undefined )
    {
        return {
            type      : attachment.type,
            mime_type : attachment.mimeType,
            data      : base64
        };
    }

    if( attachment.url )
    {
        return {
            type      : attachment.type,
            mime_type : attachment.mimeType,
            uri       : attachment.url
        };
    }

    throw new InvalidInputError( `[${provider}] Attachment of type '${attachment.type}' has neither data nor url` );
}

export class GeminiInteractionsAdapter extends BaseProviderAdapter
{
    readonly #baseUrl : string;

    constructor( config: ModelConfig )
    {
        super( config );
        this.#baseUrl = config.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
    }

    protected override get defaultCapabilities(): ModelCapabilities
    {
        return {
            structuredOutput    : true,
            embeddings          : true,
            reasoningContent    : true,
            promptCacheControl  : false,
            requestCacheControl : true,
            reasoningEffort     : true,
            multimodal          : { image : true, audio : true, video : true, document : true }
        };
    }

    protected override get supportsRequestCacheControl(): boolean
    {
        return true;
    }

    protected override get supportsReasoningEffort(): boolean
    {
        return true;
    }

    #buildHeaders( apiKey: string, includeContentType: boolean ): Record<string, string>
    {
        const headers: Record<string, string> = {
            'x-goog-api-key' : apiKey,
            'Api-Revision'   : DEFAULT_API_REVISION
        };

        if( includeContentType )
        {
            headers['Content-Type'] = 'application/json';
        }

        return headers;
    }

    public async generate( request: ModelRequest ): Promise<ModelResponse>
    {
        this.assertRequestSupported( request );

        const apiKey = this.getApiKey( 'GEMINI_API_KEY' );
        const payload = this.buildPayload( request, false );
        const transport = this.resolveTransportOptions( request );

        const response = await this.request( {
            url  : `${this.#baseUrl}/interactions`,
            init : {
                method  : 'POST',
                headers : this.#buildHeaders( apiKey, true ),
                body    : JSON.stringify( payload )
            },
            ...transport
        } );

        const data = await response.json() as RawInteractionResponse;
        const parsed = this.parseInteractionData( data );

        return this.withStructured( request, parsed );
    }

    public stream( request: ModelRequest ): AsyncIterable<ModelStreamChunk>
    {
        return this.finalizeChunks( request, this.streamChunks( request ) );
    }

    public async retrieve( interactionId: string, options?: InteractionsHelperOptions ): Promise<ModelResponse>
    {
        const apiKey = this.getApiKey( 'GEMINI_API_KEY' );
        const transport = this.resolveTransportOptions( { messages : [], ...options } );

        const response = await this.request( {
            url  : `${this.#baseUrl}/interactions/${encodeURIComponent( interactionId )}`,
            init : {
                method  : 'GET',
                headers : this.#buildHeaders( apiKey, false )
            },
            ...transport
        } );

        const data = await response.json() as RawInteractionResponse;

        return this.parseInteractionData( data );
    }

    public async cancel( interactionId: string, options?: InteractionsHelperOptions ): Promise<ModelResponse>
    {
        const apiKey = this.getApiKey( 'GEMINI_API_KEY' );
        const transport = this.resolveTransportOptions( { messages : [], ...options } );

        const response = await this.request( {
            url  : `${this.#baseUrl}/interactions/${encodeURIComponent( interactionId )}/cancel`,
            init : {
                method  : 'POST',
                headers : this.#buildHeaders( apiKey, false )
            },
            ...transport
        } );

        const data = await response.json() as RawInteractionResponse;

        return this.parseInteractionData( data );
    }

    protected async* streamChunks( request: ModelRequest ): AsyncIterable<ModelStreamChunk>
    {
        this.assertRequestSupported( request );

        const apiKey = this.getApiKey( 'GEMINI_API_KEY' );
        const payload = this.buildPayload( request, true );
        const transport = this.resolveTransportOptions( request );

        const response = await this.request( {
            url  : `${this.#baseUrl}/interactions?alt=sse`,
            init : {
                method  : 'POST',
                headers : this.#buildHeaders( apiKey, true ),
                body    : JSON.stringify( payload )
            },
            stream : true,
            ...transport
        } );

        if( !response.body )
        {
            throw new ProviderError( this.provider, 'Stream response had no body', response.status );
        }

        let sawTerminal = false;
        let sawFunctionCall = false;
        let currentResponseId: string | undefined;
        let nextCallIndex = 0;
        const callIndexByKey = new Map<string, number>();

        for await ( const event of parseSSEStream( response.body ) )
        {
            if( !event.data )
            {
                continue;
            }

            let chunkData: RawInteractionStreamEvent;

            try
            {
                chunkData = JSON.parse( event.data ) as RawInteractionStreamEvent;
            }
            catch
            {
                continue;
            }

            const eventType = event.event
                ?? ( typeof chunkData.event_type === 'string' ? chunkData.event_type : undefined )
                ?? ( typeof chunkData.type === 'string' ? chunkData.type : '' );

            if( eventType === 'interaction.created' || eventType === 'interaction.start' )
            {
                const interaction = chunkData.interaction ?? ( chunkData as unknown as RawInteractionResponse );

                if( typeof interaction.id === 'string' )
                {
                    currentResponseId = interaction.id;
                }

                yield createStreamChunk( '', {
                    responseId : currentResponseId,
                    model      : typeof interaction.model === 'string' ? interaction.model : undefined,
                    raw        : chunkData
                } );

                continue;
            }

            if( eventType === 'interaction.status_update' )
            {
                if( typeof chunkData.interaction_id === 'string' )
                {
                    currentResponseId = chunkData.interaction_id;
                }

                continue;
            }

            if( eventType === 'step.start' )
            {
                const step = chunkData.step;

                if( step?.type === 'function_call' )
                {
                    sawFunctionCall = true;
                    const index = nextCallIndex++;
                    const lookupKey = step.id ?? step.call_id;

                    if( lookupKey )
                    {
                        callIndexByKey.set( lookupKey, index );
                    }

                    if( typeof chunkData.index === 'number' )
                    {
                        callIndexByKey.set( `stepIndex:${chunkData.index}`, index );
                    }

                    const rawArgs = step.arguments ?? step.args;
                    const serializedArgs = typeof rawArgs === 'string'
                        ? rawArgs
                        : ( rawArgs !== undefined ? JSON.stringify( rawArgs ) : '' );

                    yield createStreamChunk( '', {
                        deltaToolCall : {
                            index,
                            id        : step.id ?? step.call_id,
                            name      : step.name,
                            arguments : serializedArgs
                        },
                        responseId : currentResponseId,
                        raw        : chunkData
                    } );
                }

                continue;
            }

            if( eventType === 'step.delta' || eventType === 'content.delta' )
            {
                const delta = chunkData.delta ?? ( chunkData as unknown as RawInteractionItem );

                if( delta.type === 'text' )
                {
                    yield createStreamChunk( typeof delta.text === 'string' ? delta.text : '', {
                        responseId : currentResponseId,
                        raw        : chunkData
                    } );
                }
                else if( delta.type === 'thought' )
                {
                    const thoughtText = typeof delta.text === 'string' ? delta.text : '';

                    if( thoughtText )
                    {
                        yield createStreamChunk( '', {
                            deltaReasoningContent : thoughtText,
                            responseId            : currentResponseId,
                            raw                   : chunkData
                        } );
                    }
                }
                else if( delta.type === 'arguments_delta' )
                {
                    sawFunctionCall = true;
                    const index = ( typeof chunkData.index === 'number' ? callIndexByKey.get( `stepIndex:${chunkData.index}` ) : undefined )
                        ?? ( typeof chunkData.index === 'number' ? chunkData.index : Math.max( 0, nextCallIndex - 1 ) );

                    yield createStreamChunk( '', {
                        deltaToolCall : {
                            index,
                            arguments : typeof delta.arguments === 'string' ? delta.arguments : ''
                        },
                        responseId : currentResponseId,
                        raw        : chunkData
                    } );
                }
                else if( delta.type === 'function_call' )
                {
                    sawFunctionCall = true;
                    const lookupKey = delta.id ?? delta.call_id;
                    let index: number;

                    if( lookupKey && callIndexByKey.has( lookupKey ) )
                    {
                        index = callIndexByKey.get( lookupKey )!;
                    }
                    else if( typeof chunkData.index === 'number' )
                    {
                        index = chunkData.index;

                        if( lookupKey )
                        {
                            callIndexByKey.set( lookupKey, index );
                        }
                    }
                    else
                    {
                        index = nextCallIndex++;

                        if( lookupKey )
                        {
                            callIndexByKey.set( lookupKey, index );
                        }
                    }

                    const rawArgs = delta.arguments ?? delta.args;
                    const serializedArgs = typeof rawArgs === 'string'
                        ? rawArgs
                        : ( rawArgs !== undefined ? JSON.stringify( rawArgs ) : undefined );

                    yield createStreamChunk( '', {
                        deltaToolCall : {
                            index,
                            id        : delta.id ?? delta.call_id,
                            name      : delta.name,
                            arguments : serializedArgs
                        },
                        responseId : currentResponseId,
                        raw        : chunkData
                    } );
                }

                continue;
            }

            if( eventType === 'interaction.completed' || eventType === 'interaction.complete' || eventType === 'interaction.incomplete' )
            {
                sawTerminal = true;
                const interaction = chunkData.interaction ?? ( chunkData as unknown as RawInteractionResponse );

                if( typeof interaction.id === 'string' )
                {
                    currentResponseId = interaction.id;
                }

                let finishReason: ModelResponse['finishReason'];

                if( eventType === 'interaction.incomplete' || interaction.status === 'incomplete' )
                {
                    finishReason = 'length';
                }
                else if( interaction.status === 'failed' || interaction.status === 'cancelled' )
                {
                    finishReason = 'error';
                }
                else if( interaction.status === 'requires_action' || sawFunctionCall )
                {
                    finishReason = 'tool_calls';
                }
                else
                {
                    finishReason = 'stop';
                }

                const usage = this.parseUsage(
                    interaction.usage,
                    typeof interaction.service_tier === 'string' ? interaction.service_tier : undefined
                );

                yield createStreamChunk( '', {
                    finishReason,
                    usage,
                    model      : typeof interaction.model === 'string' ? interaction.model : undefined,
                    responseId : currentResponseId,
                    raw        : chunkData
                } );

                continue;
            }

            if( eventType === 'interaction.error' || eventType === 'error' )
            {
                const errorObj = chunkData.interaction?.error ?? chunkData.error;
                const message = ( typeof errorObj?.message === 'string' ? errorObj.message : undefined )
                    ?? ( typeof chunkData.message === 'string' ? chunkData.message : 'Interaction stream failed' );
                const statusCode = typeof errorObj?.status === 'number'
                    ? errorObj.status
                    : ( typeof chunkData.status === 'number' ? chunkData.status : 502 );

                throw new ProviderError( this.provider, message, statusCode, chunkData );
            }
        }

        if( !sawTerminal )
        {
            throw new ProviderError( 
                this.provider, 
                'Stream ended without a terminal interaction event', 
                response.status 
            );
        }
    }

    protected buildPayload( request: ModelRequest, isStream: boolean ): Record<string, unknown>
    {
        const { systemInstruction, input } = this.formatInput( request );
        const payload: Record<string, unknown> = {
            model  : this.model,
            stream : isStream,
            input
        };

        if( systemInstruction )
        {
            payload.system_instruction = systemInstruction;
        }

        if( request.previousResponseId !== undefined )
        {
            payload.previous_interaction_id = request.previousResponseId;
        }

        if( request.background !== undefined )
        {
            payload.background = request.background;
        }

        const store = this.resolveStore( request );

        if( store !== undefined )
        {
            payload.store = store;
        }

        const promptCache = this.resolvePromptCache( request );

        if( promptCache?.mode === 'off' )
        {
            payload.cache_control = { mode : 'off' };
        }

        const generationConfig: Record<string, unknown> = {};
        const temperature = request.temperature ?? this.config.temperature;

        if( temperature !== undefined )
        {
            generationConfig.temperature = temperature;
        }

        const maxTokens = request.maxTokens ?? this.config.maxTokens;

        if( maxTokens !== undefined )
        {
            generationConfig.max_output_tokens = maxTokens;
        }

        if( this.config.topP !== undefined )
        {
            generationConfig.top_p = this.config.topP;
        }

        const effort = this.resolveReasoningEffort( request );

        if( effort !== undefined )
        {
            generationConfig.thinking_level = effort === 'off' ? 'none' : effort;
        }

        if( Object.keys( generationConfig ).length > 0 )
        {
            payload.generation_config = generationConfig;
        }

        const outputMode = resolveOutputMode( request );

        if( outputMode === 'json_schema' )
        {
            payload.response_mime_type = 'application/json';
            payload.response_format = {
                type      : 'text',
                mime_type : 'application/json',
                schema    : toGeminiSchema( toJsonSchema( request.outputSchema ) )
            };
        }
        else if( outputMode === 'json' )
        {
            payload.response_mime_type = 'application/json';
            payload.response_format = {
                type      : 'text',
                mime_type : 'application/json'
            };
        }

        const hasDeferredTool = Boolean(
            request.deferToolLoading || request.tools?.some( ( tool ) => {return tool.deferLoading;} )
        );

        if( request.tools && request.tools.length > 0 )
        {
            const tools: Array<Record<string, unknown>> = request.tools.map( ( tool ) => 
            {
                return {
                    type        : 'function',
                    name        : tool.name,
                    description : tool.description,
                    parameters  : toJsonSchema( tool.parameters ),
                    ...( tool.deferLoading ? { defer_loading : true } : {} )
                };
            } );

            if( hasDeferredTool )
            {
                tools.push( { type : 'tool_search' } );
            }

            payload.tools = tools;
        }
        else if( hasDeferredTool )
        {
            payload.tools = [ { type : 'tool_search' } ];
        }

        if( this.config.vendorOptions )
        {
            Object.assign( payload, this.config.vendorOptions );
        }

        if( request.rawOptions )
        {
            Object.assign( payload, request.rawOptions );
        }

        return payload;
    }

    protected formatInput( request: ModelRequest ): {
        systemInstruction? : string
        input              : Array<Record<string, unknown>>
    }
    {
        const systemParts: string[] = [];
        const input: Array<Record<string, unknown>> = [];
        const toolNamesById = new Map<string, string>();
        const systemPrompt = request.systemPrompt ?? this.config.systemPrompt;

        if( systemPrompt )
        {
            systemParts.push( systemPrompt );
        }

        for( const msg of request.messages )
        {
            if( msg.role === 'system' )
            {
                if( msg.content )
                {
                    systemParts.push( msg.content );
                }

                continue;
            }

            if( msg.role === 'assistant' && msg.toolCalls )
            {
                for( const tc of msg.toolCalls )
                {
                    toolNamesById.set( tc.id, tc.name );
                }
            }

            if( msg.role === 'tool' )
            {
                const name = msg.name
                    ?? ( msg.toolCallId ? toolNamesById.get( msg.toolCallId ) : undefined )
                    ?? msg.toolCallId
                    ?? 'unknown';
                const toolContent: Array<Record<string, unknown>> = [
                    {
                        type    : 'function_result',
                        call_id : msg.toolCallId ?? '',
                        name,
                        result  : msg.content
                    }
                ];

                if( msg.attachments && msg.attachments.length > 0 )
                {
                    for( const attachment of msg.attachments )
                    {
                        toolContent.push( formatInteractionAttachment( this.provider, attachment ) );
                    }
                }

                input.push( {
                    role    : 'user',
                    content : toolContent
                } );

                continue;
            }

            const role = msg.role === 'assistant' ? 'model' : 'user';
            const content: Array<Record<string, unknown>> = [];

            if( msg.content )
            {
                content.push( { type : 'text', text : msg.content } );
            }

            if( msg.attachments && msg.attachments.length > 0 )
            {
                for( const attachment of msg.attachments )
                {
                    content.push( formatInteractionAttachment( this.provider, attachment ) );
                }
            }

            if( msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0 )
            {
                for( const tc of msg.toolCalls )
                {
                    content.push( {
                        type      : 'function_call',
                        id        : tc.id,
                        name      : tc.name,
                        arguments : tc.arguments
                    } );
                }
            }

            input.push( { role, content } );
        }

        return {
            ...( systemParts.length > 0 ? { systemInstruction : systemParts.join( '\n\n' ) } : {} ),
            input
        };
    }

    protected parseInteractionData( data: RawInteractionResponse ): ModelResponse
    {
        let content = '';
        let reasoningContent = '';
        const toolCalls: ToolCall[] = [];
        let callIndex = 0;

        const collectItems = ( items?: RawInteractionItem[] ): void => 
        {
            if( !Array.isArray( items ) )
            {
                return;
            }

            for( const item of items )
            {
                if( item.type === 'user_input' || item.type === 'function_result' )
                {
                    continue;
                }

                if( Array.isArray( item.outputs ) )
                {
                    collectItems( item.outputs );
                    continue;
                }

                if( Array.isArray( item.content ) )
                {
                    collectItems( item.content );
                    continue;
                }

                if( item.type === 'thought' )
                {
                    if( typeof item.text === 'string' )
                    {
                        reasoningContent += item.text;
                    }
                    else if( Array.isArray( item.summary ) )
                    {
                        for( const part of item.summary )
                        {
                            if( typeof part.text === 'string' )
                            {
                                reasoningContent += part.text;
                            }
                        }
                    }
                }
                else if( item.type === 'text' && typeof item.text === 'string' )
                {
                    content += item.text;
                }
                else if( item.type === 'function_call' )
                {
                    const name = item.name ?? '';

                    toolCalls.push( {
                        id        : item.id ?? item.call_id ?? `gemini_interaction_call_${Date.now()}_${callIndex++}`,
                        name,
                        arguments : parseToolArguments( this.provider, name, item.arguments ?? item.args )
                    } );
                }
            }
        };

        collectItems( data.outputs );
        collectItems( data.steps );

        const usage = this.parseUsage(
            data.usage,
            typeof data.service_tier === 'string' ? data.service_tier : undefined
        );
        const finishReason = this.mapFinishReason( data.status, toolCalls.length > 0 );

        return {
            content,
            role             : 'assistant',
            toolCalls        : toolCalls.length > 0 ? toolCalls : undefined,
            reasoningContent : reasoningContent.length > 0 ? reasoningContent : undefined,
            usage,
            model            : typeof data.model === 'string' ? data.model : undefined,
            responseId       : typeof data.id === 'string' ? data.id : undefined,
            finishReason,
            raw              : data
        };
    }

    protected parseUsage( rawUsage?: RawInteractionUsage, serviceTier?: string ): UsageMetrics | undefined
    {
        if( !rawUsage )
        {
            return undefined;
        }

        const promptTokens = rawUsage.total_input_tokens ?? 0;
        const completionTokens = rawUsage.total_output_tokens ?? 0;
        const totalTokens = rawUsage.total_tokens ?? ( promptTokens + completionTokens );
        const thoughts = Number( rawUsage.total_thought_tokens ?? 0 );
        const resolvedServiceTier = typeof serviceTier === 'string' && serviceTier.length > 0
            ? serviceTier
            : undefined;

        const usage: UsageMetrics = {
            promptTokens,
            completionTokens,
            totalTokens,
            reasoningTokens                   : Number.isFinite( thoughts ) && thoughts > 0 ? thoughts : undefined,
            cachedPromptReadTokens            : rawUsage.total_cached_tokens,
            promptTokensInclusiveOfCacheRead  : true,
            promptTokensInclusiveOfCacheWrite : true,
            raw                               : rawUsage
        };

        if( resolvedServiceTier !== undefined )
        {
            usage.serviceTier = resolvedServiceTier;
        }

        return usage;
    }

    protected mapFinishReason( status?: string, hasToolCalls: boolean = false ): ModelResponse['finishReason']
    {
        switch ( status )
        {
            case 'completed':
                return hasToolCalls ? 'tool_calls' : 'stop';
            case 'requires_action':
                return 'tool_calls';
            case 'incomplete':
                return 'length';
            case 'failed':
            case 'cancelled':
                return 'error';
            default:
                return 'other';
        }
    }
}

export function createGeminiInteractionsModel( config: ModelConfig ): GeminiInteractionsAdapter
{
    return new GeminiInteractionsAdapter( config );
}
