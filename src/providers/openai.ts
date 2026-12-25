import { BaseProviderAdapter } from './base.js';
import type { 
    ModelCapabilities,
    ModelConfig, 
    ModelRequest, 
    ModelResponse, 
    ModelStreamChunk,
    ChatMessage,
    ToolCall,
    UsageMetrics
} from '../core/types.js';
import { toJsonSchema } from '../core/schema.js';
import { isStrictCompatible, resolveOutputMode, schemaInstruction } from '../core/structured-output.js';
import { CapabilityError, ProviderError } from '../core/error.js';
import { assertAttachmentRole, toOpenAIParts } from '../core/multimodal.js';
import { parseToolArguments } from '../core/tool-stream.js';
import { parseSSEStream, createStreamChunk } from '../core/stream.js';

interface RawOpenAIToolCall
{
    id?: string
    type?: string
    function?: {
        name?: string
        arguments?: string
    }
}

interface OpenAIChoice
{
    message?: {
        content?: string | null
        reasoning_content?: string | null
        reasoning?: string | null
        tool_calls?: RawOpenAIToolCall[]
    }
    delta?: {
        content?: string
        reasoning_content?: string | null
        reasoning?: string | null
        tool_calls?: Array<{
            index?: number
            id?: string
            function?: {
                name?: string
                arguments?: string
            }
        }>
    }
    finish_reason?: string
}

interface RawOpenAIUsage
{
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    cost?: number
    completion_tokens_details?: {
        reasoning_tokens?: number
    }
    prompt_tokens_details?: {
        cached_tokens?: number
        cache_write_tokens?: number
    }
    [key: string]: unknown
}

interface OpenAIResponse
{
    model?: string
    service_tier?: string
    choices?: OpenAIChoice[]
    usage?: RawOpenAIUsage
}

export class OpenAIProviderAdapter extends BaseProviderAdapter
{
    readonly #baseUrl: string;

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
            reasoningEffort     : true,
            promptCacheControl  : true,
            requestCacheControl : true,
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

    protected get maxTokensField(): 'max_tokens' | 'max_completion_tokens'
    {
        return /^(?:o\d|gpt-5|gpt-6)/i.test( this.model ) ? 'max_completion_tokens' : 'max_tokens';
    }

    protected override assertRequestSupported( request: ModelRequest ): void
    {
        super.assertRequestSupported( request );

        if( this.resolvePromptCache( request )?.mode === 'off' )
        {
            throw new CapabilityError( 
                this.provider, 
                'requestCacheControl', 
                'OpenAI does not support disabling prompt caching via mode \'off\'' 
            );
        }
    }

    public async generate( request: ModelRequest ): Promise<ModelResponse>
    {
        this.assertRequestSupported( request );

        const apiKey = this.getApiKey( this.defaultEnvVar );
        const payload = this.buildPayload( request, false );
        const transport = this.resolveTransportOptions( request );

        const response = await this.request( {
            url  : `${this.#baseUrl}/chat/completions`,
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

        const data = await response.json();
        const choice = data.choices?.[0];
        const message = choice?.message;

        const toolCalls = this.parseToolCalls( message?.tool_calls );
        const usage = this.parseUsage( data.usage, typeof data.service_tier === 'string' ? data.service_tier : undefined );
        const finishReason = this.mapFinishReason( choice?.finish_reason );

        const reasoning = message?.reasoning_content ?? message?.reasoning;

        return this.withStructured( request, {
            content          : message?.content ?? '',
            role             : 'assistant',
            toolCalls        : toolCalls.length > 0 ? toolCalls : undefined,
            reasoningContent : reasoning ? reasoning : undefined,
            usage,
            model            : typeof data.model === 'string' ? data.model : undefined,
            finishReason,
            raw              : data
        } );
    }

    public stream( request: ModelRequest ): AsyncIterable<ModelStreamChunk>
    {
        return this.finalizeChunks( request, this.streamChunks( request ) );
    }

    protected async* streamChunks( request: ModelRequest ): AsyncIterable<ModelStreamChunk>
    {
        this.assertRequestSupported( request );

        const apiKey = this.getApiKey( this.defaultEnvVar );
        const payload = this.buildPayload( request, true );
        const transport = this.resolveTransportOptions( request );

        const response = await this.request( {
            url  : `${this.#baseUrl}/chat/completions`,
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

        let sawDone = false;

        for await ( const event of parseSSEStream( response.body ) )
        {
            if( event.data === '[DONE]' )
            {
                sawDone = true;
                break;
            }

            let chunkData: OpenAIResponse;

            try
            {
                chunkData = JSON.parse( event.data ) as OpenAIResponse;
            }
            catch
            {
                continue;
            }

            const choice = chunkData.choices?.[0];
            const delta = choice?.delta;
            const deltaContent = delta?.content ?? '';
            const deltaReasoning = delta?.reasoning_content ?? delta?.reasoning ?? undefined;
            const finishReason = this.mapFinishReason( choice?.finish_reason );
            const usage = chunkData.usage
                ? this.parseUsage( chunkData.usage, typeof chunkData.service_tier === 'string' ? chunkData.service_tier : undefined )
                : undefined;
            const model = typeof chunkData.model === 'string' ? chunkData.model : undefined;

            // Yield one chunk per tool-call delta so multi-tool streams are preserved (R11).
            if( delta?.tool_calls && delta.tool_calls.length > 0 )
            {
                for( let i = 0; i < delta.tool_calls.length; i++ )
                {
                    const tc = delta.tool_calls[i];

                    yield createStreamChunk( i === 0 ? deltaContent : '', 
                        {
                            deltaReasoningContent : i === 0 && deltaReasoning ? deltaReasoning : undefined,
                            deltaToolCall         : {
                                index     : tc.index ?? 0,
                                id        : tc.id,
                                name      : tc.function?.name,
                                arguments : tc.function?.arguments
                            },
                            finishReason,
                            usage,
                            model,
                            raw : chunkData
                        } );
                }
            }
            else
            {
                yield createStreamChunk( deltaContent, 
                    {
                        deltaReasoningContent : deltaReasoning ? deltaReasoning : undefined,
                        finishReason,
                        usage,
                        model,
                        raw                   : chunkData
                    } );
            }
        }

        if( !sawDone )
        {
            throw new ProviderError( 
                this.provider, 
                'Stream ended without [DONE] terminator', 
                response.status 
            );
        }
    }

    protected buildPayload( request: ModelRequest, isStream: boolean ): Record<string, unknown>
    {
        const messages = this.formatMessages( request );
        const payload: Record<string, unknown> = 
            {
                model  : this.model,
                messages,
                stream : isStream
            };

        if( isStream )
        {
            payload.stream_options = { include_usage : true };
        }

        const temperature = request.temperature ?? this.config.temperature;

        if( temperature !== undefined )
        {
            payload.temperature = temperature;
        }

        const maxTokens = request.maxTokens ?? this.config.maxTokens;

        if( maxTokens !== undefined )
        {
            payload[ this.maxTokensField ] = maxTokens;
        }

        if( this.config.topP !== undefined )
        {
            payload.top_p = this.config.topP;
        }

        this.applyStructuredOutput( request, payload, messages );

        const promptCache = this.resolvePromptCache( request );

        if( promptCache?.key )
        {
            payload.prompt_cache_key = promptCache.key;
        }

        if( promptCache?.retention )
        {
            payload.prompt_cache_retention = promptCache.retention;
        }

        const effort = this.resolveReasoningEffort( request );

        if( effort && effort !== 'off' )
        {
            payload.reasoning_effort = effort;
        }

        const store = this.resolveStore( request );

        if( store !== undefined )
        {
            payload.store = store;
        }

        if( request.tools && request.tools.length > 0 )
        {
            payload.tools = request.tools.map( ( tool ) => 
            {
                return {
                    type : 'function',
                    function : 
                        {
                            name        : tool.name,
                            description : tool.description,
                            parameters  : toJsonSchema( tool.parameters )
                        }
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
                    payload.tool_choice = 
                        {
                            type     : 'function',
                            function : { name : request.toolChoice.name }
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

    /** True when assistant `reasoningContent` must be re-sent as `reasoning_content` (e.g. DeepSeek). */
    protected get echoesReasoningContent(): boolean
    {
        return false;
    }

    /**
     * Wire format for `outputSchema`. OpenAI-compatible providers without `json_schema`
     * (e.g. DeepSeek) override this to 'json_object'.
     */
    protected get structuredWireFormat(): 'json_schema' | 'json_object'
    {
        return 'json_schema';
    }

    protected applyStructuredOutput( 
        request: ModelRequest, 
        payload: Record<string, unknown>, 
        messages: Array<Record<string, unknown>> 
    ): void
    {
        const mode = resolveOutputMode( request );

        if( !mode )
        {
            return;
        }

        const useSchema = mode === 'json_schema' && this.structuredWireFormat === 'json_schema';

        if( useSchema )
        {
            const schema = toJsonSchema( request.outputSchema );

            payload.response_format = {
                type        : 'json_schema',
                json_schema : { name : 'response', strict : isStrictCompatible( schema ), schema }
            };

            return;
        }

        if( mode === 'json_schema' )
        {
            this.emitWarning( {
                code    : 'STRUCTURED_OUTPUT_DOWNGRADE',
                message : `${this.provider} has no json_schema response format; using json_object with the schema in a system instruction`,
                details : { provider : this.provider, model : this.model }
            } );
        }

        payload.response_format = { type : 'json_object' };
        messages.unshift( { role : 'system', content : schemaInstruction( request.outputSchema ) } );
    }

    protected formatMessages( request: ModelRequest ): Array<Record<string, unknown>>
    {
        const formatted: Array<Record<string, unknown>> = [];
        const systemPrompt = request.systemPrompt ?? this.config.systemPrompt;
        const hasSystemMsg = request.messages.some( ( m ) => {return m.role === 'system';} );

        if( systemPrompt && !hasSystemMsg )
        {
            formatted.push( { role : 'system', content : systemPrompt } );
        }

        const pendingToolAttachments: Array<Record<string, unknown>> = [];

        for( const msg of request.messages )
        {
            if( msg.role !== 'tool' && pendingToolAttachments.length > 0 )
            {
                formatted.push( ...pendingToolAttachments );
                pendingToolAttachments.length = 0;
            }

            formatted.push( this.formatSingleMessage( msg ) );

            if( msg.role === 'tool' && msg.attachments && msg.attachments.length > 0 )
            {
                pendingToolAttachments.push( {
                    role    : 'user',
                    content : toOpenAIParts(
                        this.provider,
                        `[Attachments returned by tool '${msg.name ?? msg.toolCallId ?? 'tool'}']`,
                        msg.attachments
                    )
                } );
            }
        }

        if( pendingToolAttachments.length > 0 )
        {
            formatted.push( ...pendingToolAttachments );
        }

        return formatted;
    }

    protected formatSingleMessage( msg: ChatMessage ): Record<string, unknown>
    {
        assertAttachmentRole( msg.role, msg.attachments );

        if( msg.role === 'tool' )
        {
            return {
                role         : 'tool',
                tool_call_id : msg.toolCallId ?? '',
                content      : msg.content
            };
        }

        if( msg.role === 'assistant' )
        {
            const res: Record<string, unknown> = 
                {
                    role    : 'assistant',
                    content : msg.content || null
                };

            if( this.echoesReasoningContent && msg.reasoningContent !== undefined )
            {
                res.reasoning_content = msg.reasoningContent;
            }

            if( msg.toolCalls && msg.toolCalls.length > 0 )
            {
                res.tool_calls = msg.toolCalls.map( ( tc ) => 
                {
                    return {
                        id   : tc.id,
                        type : 'function',
                        function : 
                            {
                                name      : tc.name,
                                arguments : typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify( tc.arguments )
                            }
                    };
                } );
            }

            return res;
        }

        if( msg.attachments && msg.attachments.length > 0 )
        {
            return {
                role    : msg.role,
                content : toOpenAIParts( this.provider, msg.content, msg.attachments )
            };
        }

        return {
            role    : msg.role,
            content : msg.content
        };
    }

    protected parseToolCalls( rawToolCalls?: RawOpenAIToolCall[] ): ToolCall[]
    {
        if( !rawToolCalls || !Array.isArray( rawToolCalls ) )
        {
            return [];
        }

        const parsed: ToolCall[] = [];

        for( const tc of rawToolCalls )
        {
            if( tc.type === 'function' && tc.function )
            {
                const name = tc.function.name ?? '';

                parsed.push( 
                    {
                        id        : tc.id ?? '',
                        name,
                        arguments : parseToolArguments( this.provider, name, tc.function.arguments )
                    } );
            }
        }

        return parsed;
    }

    protected parseUsage( rawUsage?: RawOpenAIUsage, serviceTier?: string ): UsageMetrics | undefined
    {
        if( !rawUsage )
        {
            return undefined;
        }

        const reportedCostUSD = typeof rawUsage.cost === 'number' && Number.isFinite( rawUsage.cost ) && rawUsage.cost >= 0
            ? rawUsage.cost
            : undefined;
        const resolvedServiceTier = typeof serviceTier === 'string' && serviceTier.length > 0
            ? serviceTier
            : undefined;

        const usage: UsageMetrics = 
            {
                promptTokens                      : rawUsage.prompt_tokens ?? 0,
                completionTokens                  : rawUsage.completion_tokens ?? 0,
                totalTokens                       : rawUsage.total_tokens ?? 0,
                reasoningTokens                   : rawUsage.completion_tokens_details?.reasoning_tokens,
                cachedPromptReadTokens            : rawUsage.prompt_tokens_details?.cached_tokens,
                cachedPromptWriteTokens           : rawUsage.prompt_tokens_details?.cache_write_tokens,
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

    protected mapFinishReason( reason?: string ): ModelResponse['finishReason']
    {
        switch ( reason )
        {
            case 'stop':
                return 'stop';
            case 'tool_calls':
                return 'tool_calls';
            case 'length':
                return 'length';
            case 'content_filter':
                return 'content_filter';
            default:
                return 'other';
        }
    }
}
