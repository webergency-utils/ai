import { BaseProviderAdapter } from './base.js';
import type { 
    ChatMessage,
    ModelCapabilities,
    ModelConfig,
    ModelRequest,
    ModelResponse,
    ModelStreamChunk,
    ToolCall,
    UsageMetrics
} from '../core/types.js';
import { toJsonSchema } from '../core/schema.js';
import { isStrictCompatible, resolveOutputMode } from '../core/structured-output.js';
import { ProviderError } from '../core/error.js';
import { assertAttachmentRole, toOpenAIParts } from '../core/multimodal.js';
import { parseToolArguments } from '../core/tool-stream.js';
import { createStreamChunk, parseSSEStream } from '../core/stream.js';

interface RawResponsesContentPart
{
    type? : string
    text? : string
}

interface RawResponsesOutputItem
{
    id?        : string
    type?      : string
    call_id?   : string
    name?      : string
    arguments? : string
    content?   : RawResponsesContentPart[]
    summary?   : RawResponsesContentPart[]
}

interface RawResponsesUsage
{
    input_tokens?         : number
    output_tokens?        : number
    total_tokens?         : number
    cost?                 : number
    input_tokens_details? : {
        cached_tokens?      : number
        cache_write_tokens? : number
    }
    output_tokens_details? : {
        reasoning_tokens? : number
    }
    [key: string]: unknown
}

interface RawResponsesResponse
{
    id?           : string
    model?        : string
    status?       : string
    service_tier? : string
    output?       : RawResponsesOutputItem[]
    usage?        : RawResponsesUsage
    error?        : {
        message? : string
        code?    : string
        status?  : number
    }
    [key: string]: unknown
}

interface RawResponsesStreamEvent
{
    type?         : string
    delta?        : string
    item_id?      : string
    call_id?      : string
    output_index? : number
    item?         : RawResponsesOutputItem
    response?     : RawResponsesResponse
    message?      : string
    status?       : number
    error?        : {
        message? : string
        code?    : string
        status?  : number
    }
    [key: string]: unknown
}

export type ResponsesHelperOptions = Pick<
    ModelRequest,
    'signal' | 'timeoutMs' | 'retry' | 'onAttempt' | 'traceparent'
>;

function adaptOpenAIPartToResponses( part: Record<string, unknown> ): Record<string, unknown>
{
    if( part.type === 'text' )
    {
        return {
            type : 'input_text',
            text : part.text
        };
    }

    if( part.type === 'image_url' )
    {
        const imageUrl = part.image_url as { url?: string } | undefined;

        return {
            type      : 'input_image',
            image_url : imageUrl?.url
        };
    }

    if( part.type === 'file' )
    {
        const file = part.file as { filename?: string, file_data?: string } | undefined;

        return {
            type      : 'input_file',
            filename  : file?.filename,
            file_data : file?.file_data
        };
    }

    return part;
}

export class OpenAIResponsesAdapter extends BaseProviderAdapter
{
    readonly #baseUrl : string;

    constructor( config: ModelConfig )
    {
        super( config );
        this.#baseUrl = config.baseUrl ?? 'https://api.openai.com/v1';
    }

    protected get defaultEnvVar(): string
    {
        return 'OPENAI_API_KEY';
    }

    protected override get defaultCapabilities(): ModelCapabilities
    {
        return {
            structuredOutput    : true,
            embeddings          : true,
            reasoningContent    : true,
            promptCacheControl  : true,
            requestCacheControl : true,
            reasoningEffort     : true,
            multimodal          : { image : true, audio : true, video : false, document : true }
        };
    }

    protected override get supportsPromptCacheKey(): boolean
    {
        return true;
    }

    protected override get supportsRequestCacheControl(): boolean
    {
        return true;
    }

    protected override get supportsReasoningEffort(): boolean
    {
        return true;
    }

    public async generate( request: ModelRequest ): Promise<ModelResponse>
    {
        this.assertRequestSupported( request );

        const apiKey = this.getApiKey( this.defaultEnvVar );
        const payload = this.buildPayload( request, false );
        const transport = this.resolveTransportOptions( request );

        const response = await this.request( {
            url  : `${this.#baseUrl}/responses`,
            init : {
                method  : 'POST',
                headers : {
                    'Content-Type'  : 'application/json',
                    'Authorization' : `Bearer ${apiKey}`
                },
                body : JSON.stringify( payload )
            },
            ...transport
        } );

        const data = await response.json() as RawResponsesResponse;
        const parsed = this.parseResponseData( data );

        return this.withStructured( request, parsed );
    }

    public stream( request: ModelRequest ): AsyncIterable<ModelStreamChunk>
    {
        return this.finalizeChunks( request, this.streamChunks( request ) );
    }

    public async retrieve( responseId: string, options?: ResponsesHelperOptions ): Promise<ModelResponse>
    {
        const apiKey = this.getApiKey( this.defaultEnvVar );
        const transport = this.resolveTransportOptions( { messages : [], ...options } );

        const response = await this.request( {
            url  : `${this.#baseUrl}/responses/${encodeURIComponent( responseId )}`,
            init : {
                method  : 'GET',
                headers : {
                    'Authorization' : `Bearer ${apiKey}`
                }
            },
            ...transport
        } );

        const data = await response.json() as RawResponsesResponse;

        return this.parseResponseData( data );
    }

    public async cancel( responseId: string, options?: ResponsesHelperOptions ): Promise<ModelResponse>
    {
        const apiKey = this.getApiKey( this.defaultEnvVar );
        const transport = this.resolveTransportOptions( { messages : [], ...options } );

        const response = await this.request( {
            url  : `${this.#baseUrl}/responses/${encodeURIComponent( responseId )}/cancel`,
            init : {
                method  : 'POST',
                headers : {
                    'Authorization' : `Bearer ${apiKey}`
                }
            },
            ...transport
        } );

        const data = await response.json() as RawResponsesResponse;

        return this.parseResponseData( data );
    }

    protected async* streamChunks( request: ModelRequest ): AsyncIterable<ModelStreamChunk>
    {
        this.assertRequestSupported( request );

        const apiKey = this.getApiKey( this.defaultEnvVar );
        const payload = this.buildPayload( request, true );
        const transport = this.resolveTransportOptions( request );

        const response = await this.request( {
            url  : `${this.#baseUrl}/responses`,
            init : {
                method  : 'POST',
                headers : {
                    'Content-Type'  : 'application/json',
                    'Authorization' : `Bearer ${apiKey}`
                },
                body : JSON.stringify( payload )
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
            if( event.data === '[DONE]' )
            {
                break;
            }

            let chunkData: RawResponsesStreamEvent;

            try
            {
                chunkData = JSON.parse( event.data ) as RawResponsesStreamEvent;
            }
            catch
            {
                continue;
            }

            const eventType = event.event ?? ( typeof chunkData.type === 'string' ? chunkData.type : '' );

            if( eventType === 'response.created' )
            {
                const resp = chunkData.response;

                if( typeof resp?.id === 'string' )
                {
                    currentResponseId = resp.id;
                }

                yield createStreamChunk( '', {
                    responseId : currentResponseId,
                    model      : typeof resp?.model === 'string' ? resp.model : undefined,
                    raw        : chunkData
                } );

                continue;
            }

            if( eventType === 'response.output_text.delta' )
            {
                const delta = typeof chunkData.delta === 'string' ? chunkData.delta : '';

                yield createStreamChunk( delta, {
                    responseId : currentResponseId,
                    raw        : chunkData
                } );

                continue;
            }

            if( eventType === 'response.reasoning_summary_text.delta' )
            {
                const delta = typeof chunkData.delta === 'string' ? chunkData.delta : '';

                if( delta )
                {
                    yield createStreamChunk( '', {
                        deltaReasoningContent : delta,
                        responseId            : currentResponseId,
                        raw                   : chunkData
                    } );
                }

                continue;
            }

            if( eventType === 'response.output_item.added' )
            {
                const item = chunkData.item;

                if( item?.type === 'function_call' )
                {
                    sawFunctionCall = true;
                    const index = nextCallIndex++;

                    if( item.id )
                    {
                        callIndexByKey.set( item.id, index );
                    }

                    if( item.call_id )
                    {
                        callIndexByKey.set( item.call_id, index );
                    }

                    yield createStreamChunk( '', {
                        deltaToolCall : {
                            index,
                            id        : item.call_id ?? item.id,
                            name      : item.name,
                            arguments : typeof item.arguments === 'string' ? item.arguments : ''
                        },
                        responseId : currentResponseId,
                        raw        : chunkData
                    } );
                }

                continue;
            }

            if( eventType === 'response.function_call_arguments.delta' )
            {
                const lookupKey = chunkData.item_id ?? chunkData.call_id;
                const index = ( lookupKey ? callIndexByKey.get( lookupKey ) : undefined )
                    ?? ( typeof chunkData.output_index === 'number' ? chunkData.output_index : 0 );
                const delta = typeof chunkData.delta === 'string' ? chunkData.delta : '';

                sawFunctionCall = true;

                yield createStreamChunk( '', {
                    deltaToolCall : {
                        index,
                        arguments : delta
                    },
                    responseId : currentResponseId,
                    raw        : chunkData
                } );

                continue;
            }

            if( eventType === 'response.completed' || eventType === 'response.incomplete' )
            {
                sawTerminal = true;
                const resp = chunkData.response ?? ( chunkData as unknown as RawResponsesResponse );

                if( typeof resp.id === 'string' )
                {
                    currentResponseId = resp.id;
                }

                const hasOutputToolCall = Array.isArray( resp.output )
                    && resp.output.some( ( item ) => {return item.type === 'function_call';} );
                const finishReason: ModelResponse['finishReason'] = eventType === 'response.incomplete'
                    ? 'length'
                    : ( ( sawFunctionCall || hasOutputToolCall ) ? 'tool_calls' : 'stop' );
                const usage = this.parseUsage(
                    resp.usage,
                    typeof resp.service_tier === 'string' ? resp.service_tier : undefined
                );

                yield createStreamChunk( '', {
                    finishReason,
                    usage,
                    model      : typeof resp.model === 'string' ? resp.model : undefined,
                    responseId : currentResponseId,
                    raw        : chunkData
                } );

                continue;
            }

            if( eventType === 'response.failed' || eventType === 'error' )
            {
                const errorObj = chunkData.response?.error ?? chunkData.error;
                const message = ( typeof errorObj?.message === 'string' ? errorObj.message : undefined )
                    ?? ( typeof chunkData.message === 'string' ? chunkData.message : 'Responses stream failed' );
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
                'Stream ended without a terminal response event', 
                response.status 
            );
        }
    }

    protected buildPayload( request: ModelRequest, isStream: boolean ): Record<string, unknown>
    {
        const { instructions, input } = this.formatInput( request );
        const payload: Record<string, unknown> = {
            model  : this.model,
            stream : isStream,
            input
        };

        if( instructions )
        {
            payload.instructions = instructions;
        }

        if( request.previousResponseId !== undefined )
        {
            payload.previous_response_id = request.previousResponseId;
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

        const temperature = request.temperature ?? this.config.temperature;

        if( temperature !== undefined )
        {
            payload.temperature = temperature;
        }

        const maxTokens = request.maxTokens ?? this.config.maxTokens;

        if( maxTokens !== undefined )
        {
            payload.max_output_tokens = maxTokens;
        }

        if( this.config.topP !== undefined )
        {
            payload.top_p = this.config.topP;
        }

        const effort = this.resolveReasoningEffort( request );

        if( effort && effort !== 'off' )
        {
            payload.reasoning = { effort };
        }

        const promptCache = this.resolvePromptCache( request );

        if( promptCache?.key )
        {
            payload.prompt_cache_key = promptCache.key;
        }

        if( promptCache?.retention === '24h' )
        {
            payload.prompt_cache_retention = '24h';
        }

        const optionTtl = promptCache?.retention !== undefined && promptCache.retention !== '24h'
            ? promptCache.retention
            : undefined;

        if( promptCache && ( promptCache.mode !== undefined || optionTtl !== undefined ) )
        {
            payload.prompt_cache_options = {
                ...( promptCache.mode !== undefined ? { mode : promptCache.mode } : {} ),
                ...( optionTtl !== undefined ? { ttl : optionTtl } : {} )
            };
        }

        const outputMode = resolveOutputMode( request );

        if( outputMode === 'json_schema' )
        {
            const schema = toJsonSchema( request.outputSchema );

            payload.text = {
                format : {
                    type   : 'json_schema',
                    name   : 'response',
                    strict : isStrictCompatible( schema ),
                    schema
                }
            };
        }
        else if( outputMode === 'json' )
        {
            payload.text = {
                format : {
                    type : 'json_object'
                }
            };
        }

        if( request.tools && request.tools.length > 0 )
        {
            payload.tools = request.tools.map( ( tool ) => 
            {
                return {
                    type        : 'function',
                    name        : tool.name,
                    description : tool.description,
                    parameters  : toJsonSchema( tool.parameters )
                };
            } );

            if( request.toolChoice )
            {
                if( typeof request.toolChoice === 'string' )
                {
                    payload.tool_choice = request.toolChoice;
                }
                else if( 'name' in request.toolChoice )
                {
                    payload.tool_choice = {
                        type : 'function',
                        name : request.toolChoice.name
                    };
                }
            }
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
        instructions? : string
        input         : Array<Record<string, unknown>>
    }
    {
        const instructionParts: string[] = [];
        const input: Array<Record<string, unknown>> = [];
        const systemPrompt = request.systemPrompt ?? this.config.systemPrompt;

        if( systemPrompt )
        {
            instructionParts.push( systemPrompt );
        }

        for( const msg of request.messages )
        {
            if( msg.role === 'system' )
            {
                if( msg.content )
                {
                    instructionParts.push( msg.content );
                }

                continue;
            }

            input.push( ...this.formatMessageItems( msg ) );
        }

        return {
            ...( instructionParts.length > 0 ? { instructions : instructionParts.join( '\n\n' ) } : {} ),
            input
        };
    }

    protected formatMessageItems( msg: ChatMessage ): Array<Record<string, unknown>>
    {
        assertAttachmentRole( msg.role, msg.attachments );

        if( msg.role === 'tool' )
        {
            const output = msg.attachments && msg.attachments.length > 0
                ? toOpenAIParts( this.provider, msg.content, msg.attachments ).map( adaptOpenAIPartToResponses )
                : msg.content;

            return [
                {
                    type    : 'function_call_output',
                    call_id : msg.toolCallId ?? '',
                    output
                }
            ];
        }

        if( msg.role === 'assistant' )
        {
            const items: Array<Record<string, unknown>> = [];

            if( msg.content || !msg.toolCalls || msg.toolCalls.length === 0 )
            {
                items.push( {
                    role    : 'assistant',
                    content : msg.content
                } );
            }

            if( msg.toolCalls && msg.toolCalls.length > 0 )
            {
                for( const tc of msg.toolCalls )
                {
                    items.push( {
                        type      : 'function_call',
                        call_id   : tc.id,
                        name      : tc.name,
                        arguments : typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify( tc.arguments )
                    } );
                }
            }

            return items;
        }

        if( msg.attachments && msg.attachments.length > 0 )
        {
            return [
                {
                    role    : 'user',
                    content : toOpenAIParts( this.provider, msg.content, msg.attachments ).map( adaptOpenAIPartToResponses )
                }
            ];
        }

        return [
            {
                role    : 'user',
                content : msg.content
            }
        ];
    }

    protected parseResponseData( data: RawResponsesResponse ): ModelResponse
    {
        let content = '';
        let reasoningContent = '';
        const toolCalls: ToolCall[] = [];

        if( Array.isArray( data.output ) )
        {
            for( const item of data.output )
            {
                if( item.type === 'message' && Array.isArray( item.content ) )
                {
                    for( const part of item.content )
                    {
                        if( part.type === 'output_text' && typeof part.text === 'string' )
                        {
                            content += part.text;
                        }
                    }
                }
                else if( item.type === 'reasoning' && Array.isArray( item.summary ) )
                {
                    for( const part of item.summary )
                    {
                        if( typeof part.text === 'string' )
                        {
                            reasoningContent += part.text;
                        }
                    }
                }
                else if( item.type === 'function_call' )
                {
                    const name = item.name ?? '';

                    toolCalls.push( {
                        id        : item.call_id ?? item.id ?? '',
                        name,
                        arguments : parseToolArguments( this.provider, name, item.arguments )
                    } );
                }
            }
        }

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

    protected parseUsage( rawUsage?: RawResponsesUsage, serviceTier?: string ): UsageMetrics | undefined
    {
        if( !rawUsage )
        {
            return undefined;
        }

        const promptTokens = rawUsage.input_tokens ?? 0;
        const completionTokens = rawUsage.output_tokens ?? 0;
        const totalTokens = rawUsage.total_tokens ?? ( promptTokens + completionTokens );
        const reportedCostUSD = typeof rawUsage.cost === 'number' && Number.isFinite( rawUsage.cost ) && rawUsage.cost >= 0
            ? rawUsage.cost
            : undefined;
        const resolvedServiceTier = typeof serviceTier === 'string' && serviceTier.length > 0
            ? serviceTier
            : undefined;

        const usage: UsageMetrics = {
            promptTokens,
            completionTokens,
            totalTokens,
            reasoningTokens                   : rawUsage.output_tokens_details?.reasoning_tokens,
            cachedPromptReadTokens            : rawUsage.input_tokens_details?.cached_tokens,
            cachedPromptWriteTokens           : rawUsage.input_tokens_details?.cache_write_tokens,
            promptTokensInclusiveOfCacheRead  : true,
            promptTokensInclusiveOfCacheWrite : true,
            raw                               : rawUsage
        };

        if( reportedCostUSD !== undefined )
        {
            usage.reportedCostUSD = reportedCostUSD;
        }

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

export function createOpenAIResponsesModel( config: ModelConfig ): OpenAIResponsesAdapter
{
    return new OpenAIResponsesAdapter( config );
}
