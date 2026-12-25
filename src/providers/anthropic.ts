import { BaseProviderAdapter } from './base.js';
import type { 
    ModelCapabilities,
    CacheControl,
    ModelConfig, 
    ModelRequest, 
    ModelResponse, 
    ModelStreamChunk,
    ToolCall,
    UsageMetrics
} from '../core/types.js';
import { toJsonSchema } from '../core/schema.js';
import { InvalidInputError, ProviderError } from '../core/error.js';
import { toAnthropicBlocks } from '../core/multimodal.js';
import { parseToolArguments } from '../core/tool-stream.js';
import { parseSSEStream, createStreamChunk } from '../core/stream.js';

interface RawAnthropicUsage
{
    input_tokens?: number
    output_tokens?: number
    cache_creation_input_tokens?: number
    cache_read_input_tokens?: number
    [key: string]: unknown
}

interface RawAnthropicContentBlock
{
    type: 'text' | 'tool_use' | 'thinking'
    text?: string
    thinking?: string
    signature?: string
    id?: string
    name?: string
    input?: Record<string, unknown>
}

interface AnthropicThinkingBlock
{
    type: 'thinking'
    thinking: string
    signature?: string
}

interface RawAnthropicResponse
{
    id?: string
    type?: string
    role?: string
    model?: string
    content?: RawAnthropicContentBlock[]
    stop_reason?: string
    usage?: RawAnthropicUsage
}

export class AnthropicProviderAdapter extends BaseProviderAdapter
{
    readonly #baseUrl: string;

    constructor( config: ModelConfig )
    {
        super( config );
        this.#baseUrl = config.baseUrl ?? 'https://api.anthropic.com';
    }

    protected override get defaultCapabilities(): ModelCapabilities
    {
        return {
            structuredOutput    : true,
            embeddings          : false,
            reasoningContent    : true,
            reasoningEffort     : true,
            promptCacheControl  : true,
            requestCacheControl : false,
            multimodal          : { image : true, audio : false, video : false, document : true }
        };
    }

    protected override get supportsMessageCacheControl(): boolean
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

        const apiKey = this.getApiKey( 'ANTHROPIC_API_KEY' );
        const payload = this.buildPayload( request, false );
        const transport = this.resolveTransportOptions( request );

        const response = await this.request( {
            url  : `${this.#baseUrl}/v1/messages`,
            init : {
                method  : 'POST',
                headers : this.#buildHeaders( apiKey, request ),
                body    : JSON.stringify( payload )
            },
            ...transport
        } );

        const data = await response.json() as RawAnthropicResponse;
        let content = '';
        let reasoningContent = '';
        const thinkingBlocks: AnthropicThinkingBlock[] = [];
        const toolCalls: ToolCall[] = [];

        if( data.content && Array.isArray( data.content ) )
        {
            for( const block of data.content )
            {
                if( block.type === 'thinking' )
                {
                    const thinking = block.thinking ?? '';

                    reasoningContent += thinking;

                    const entry: AnthropicThinkingBlock = 
                        {
                            type : 'thinking',
                            thinking
                        };

                    if( block.signature !== undefined )
                    {
                        entry.signature = block.signature;
                    }

                    thinkingBlocks.push( entry );
                }
                else if( block.type === 'text' && block.text )
                {
                    content += block.text;
                }
                else if( block.type === 'tool_use' )
                {
                    const name = block.name ?? '';

                    toolCalls.push( 
                        {
                            id        : block.id ?? '',
                            name,
                            arguments : parseToolArguments( this.provider, name, block.input )
                        } );
                }
            }
        }

        const finishReason = this.mapFinishReason( data.stop_reason );
        const usage = this.parseUsage( data.usage );

        return this.withStructured( request, {
            content,
            role             : 'assistant',
            toolCalls        : toolCalls.length > 0 ? toolCalls : undefined,
            reasoningContent : reasoningContent ? reasoningContent : undefined,
            providerMetadata : thinkingBlocks.length > 0 ? { anthropic : { thinkingBlocks } } : undefined,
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

        const apiKey = this.getApiKey( 'ANTHROPIC_API_KEY' );
        const payload = this.buildPayload( request, true );
        const transport = this.resolveTransportOptions( request );

        const response = await this.request( {
            url  : `${this.#baseUrl}/v1/messages`,
            init : {
                method  : 'POST',
                headers : this.#buildHeaders( apiKey, request ),
                body    : JSON.stringify( payload )
            },
            stream : true,
            ...transport
        } );

        if( !response.body )
        {
            throw new ProviderError( this.provider, 'Stream response had no body', response.status );
        }

        let accumulatedUsage: RawAnthropicUsage = {};
        const activeToolCalls = new Map<number, { id: string, name: string }>();
        const thinkingBlocks = new Map<number, AnthropicThinkingBlock>();
        let sawMessageStop = false;
        let servedModel: string | undefined;

        for await ( const event of parseSSEStream( response.body ) )
        {
            if( event.event === 'error' || ( event.data && event.data.includes( '"type":"error"' ) ) )
            {
                let errorMessage = 'Stream error from provider';

                try
                {
                    const parsed = JSON.parse( event.data ) as { error?: { message?: string }, message?: string };
                    errorMessage = parsed.error?.message ?? parsed.message ?? errorMessage;
                }
                catch
                {
                    // Keep default message.
                }

                throw new ProviderError( this.provider, errorMessage, 200, event.data );
            }

            if( !event.data )
            {
                continue;
            }

            let eventData: Record<string, unknown>;

            try
            {
                eventData = JSON.parse( event.data );
            }
            catch
            {
                continue;
            }

            const eventType = ( eventData.type as string ) ?? event.event;

            if( eventType === 'error' )
            {
                const errObj = eventData.error as { message?: string } | undefined;
                throw new ProviderError( 
                    this.provider, 
                    errObj?.message ?? 'Stream error from provider', 
                    200, 
                    eventData 
                );
            }

            if( eventType === 'message_start' )
            {
                const msg = eventData.message as Record<string, unknown> | undefined;

                if( typeof msg?.model === 'string' )
                {
                    servedModel = msg.model;
                }

                if( msg?.usage )
                {
                    accumulatedUsage = { ...accumulatedUsage, ...( msg.usage as RawAnthropicUsage ) };
                }
                continue;
            }

            if( eventType === 'content_block_start' )
            {
                const block = eventData.content_block as RawAnthropicContentBlock | undefined;
                const index = ( eventData.index as number ) ?? 0;

                if( block?.type === 'thinking' )
                {
                    const entry: AnthropicThinkingBlock = 
                        {
                            type     : 'thinking',
                            thinking : block.thinking ?? ''
                        };

                    if( block.signature !== undefined )
                    {
                        entry.signature = block.signature;
                    }

                    thinkingBlocks.set( index, entry );

                    if( entry.thinking )
                    {
                        yield createStreamChunk( '', { deltaReasoningContent : entry.thinking, raw : eventData } );
                    }
                }
                else if( block?.type === 'tool_use' )
                {
                    activeToolCalls.set( index, { id : block.id ?? '', name : block.name ?? '' } );
                    yield createStreamChunk( '', 
                        {
                            deltaToolCall : 
                                {
                                    index,
                                    id        : block.id,
                                    name      : block.name,
                                    arguments : ''
                                },
                            raw : eventData
                        } );
                }
                continue;
            }

            if( eventType === 'content_block_delta' )
            {
                const delta = eventData.delta as Record<string, unknown> | undefined;
                const index = ( eventData.index as number ) ?? 0;

                if( delta?.type === 'text_delta' && typeof delta.text === 'string' )
                {
                    yield createStreamChunk( delta.text, { raw : eventData } );
                }
                else if( delta?.type === 'thinking_delta' && typeof delta.thinking === 'string' )
                {
                    const entry = thinkingBlocks.get( index ) ?? { type : 'thinking' as const, thinking : '' };
                    entry.thinking += delta.thinking;
                    thinkingBlocks.set( index, entry );

                    yield createStreamChunk( '', { deltaReasoningContent : delta.thinking, raw : eventData } );
                }
                else if( delta?.type === 'signature_delta' && typeof delta.signature === 'string' )
                {
                    const entry = thinkingBlocks.get( index ) ?? { type : 'thinking' as const, thinking : '' };
                    entry.signature = ( entry.signature ?? '' ) + delta.signature;
                    thinkingBlocks.set( index, entry );
                }
                else if( delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string' )
                {
                    const toolInfo = activeToolCalls.get( index );

                    yield createStreamChunk( '', 
                        {
                            deltaToolCall : 
                                {
                                    index,
                                    id        : toolInfo?.id,
                                    name      : toolInfo?.name,
                                    arguments : delta.partial_json
                                },
                            raw : eventData
                        } );
                }
                continue;
            }

            if( eventType === 'message_delta' )
            {
                const delta = eventData.delta as Record<string, unknown> | undefined;
                const stopReason = delta?.stop_reason as string | undefined;

                if( eventData.usage )
                {
                    accumulatedUsage = { ...accumulatedUsage, ...( eventData.usage as RawAnthropicUsage ) };
                }

                const orderedThinking = Array.from( thinkingBlocks.entries() )
                    .sort( ( a, b ) => {return a[0] - b[0];} )
                    .map( ( pair ) => {return pair[1];} );

                yield createStreamChunk( '', 
                    {
                        finishReason     : this.mapFinishReason( stopReason ),
                        usage            : this.parseUsage( accumulatedUsage ),
                        model            : servedModel,
                        providerMetadata : orderedThinking.length > 0 ? { anthropic : { thinkingBlocks : orderedThinking } } : undefined,
                        raw              : eventData
                    } );
                continue;
            }

            if( eventType === 'message_stop' )
            {
                sawMessageStop = true;
                break;
            }
        }

        if( !sawMessageStop )
        {
            throw new ProviderError( 
                this.provider, 
                'Stream ended without message_stop terminator', 
                response.status 
            );
        }
    }

    protected buildPayload( request: ModelRequest, isStream: boolean ): Record<string, unknown>
    {
        const { system, messages } = this.formatMessagesAndSystem( request );
        const maxTokens = request.maxTokens ?? this.config.maxTokens ?? 4096;

        const payload: Record<string, unknown> = 
            {
                model      : this.model,
                max_tokens : maxTokens,
                messages,
                stream     : isStream
            };

        if( system )
        {
            payload.system = system;
        }

        const temperature = request.temperature ?? this.config.temperature;

        if( temperature !== undefined )
        {
            payload.temperature = temperature;
        }

        if( this.config.topP !== undefined )
        {
            payload.top_p = this.config.topP;
        }

        if( request.outputSchema )
        {
            this.applyStructuredOutput( request, payload );
        }

        if( request.tools && request.tools.length > 0 )
        {
            payload.tools = request.tools.map( ( tool ) => 
            {
                return {
                    name         : tool.name,
                    description  : tool.description,
                    input_schema : toJsonSchema( tool.parameters )
                };
            } );

            if( request.toolChoice )
            {
                if( request.toolChoice === 'auto' )
                {
                    payload.tool_choice = { type : 'auto' };
                }
                else if( request.toolChoice === 'required' )
                {
                    payload.tool_choice = { type : 'any' };
                }
                else if( typeof request.toolChoice === 'object' && 'name' in request.toolChoice )
                {
                    payload.tool_choice = { type : 'tool', name : request.toolChoice.name };
                }
            }
        }

        const effort = this.resolveReasoningEffort( request );

        if( effort && effort !== 'off' )
        {
            const existing = payload.output_config && typeof payload.output_config === 'object' && !Array.isArray( payload.output_config )
                ? payload.output_config as Record<string, unknown>
                : {};

            payload.output_config = { ...existing, effort };

            const hasThinkingOverride = this.config.vendorOptions?.thinking !== undefined
                || request.rawOptions?.thinking !== undefined;

            if( !hasThinkingOverride )
            {
                payload.thinking = { type : 'adaptive' };
            }
        }

        if( this.config.vendorOptions )
        {
            this.#mergeOptions( payload, this.config.vendorOptions );
        }

        if( request.rawOptions )
        {
            this.#mergeOptions( payload, request.rawOptions );
        }

        return payload;
    }

    #mergeOptions( payload: Record<string, unknown>, options: Record<string, unknown> ): void
    {
        const existingOutputConfig = payload.output_config;
        const overrideOutputConfig = options.output_config;

        Object.assign( payload, options );

        if( this.#isPlainObject( existingOutputConfig ) && this.#isPlainObject( overrideOutputConfig ) )
        {
            payload.output_config = { ...existingOutputConfig, ...overrideOutputConfig };
        }
    }

    #isPlainObject( value: unknown ): value is Record<string, unknown>
    {
        return value !== null && typeof value === 'object' && !Array.isArray( value );
    }

    /**
     * Anthropic native structured output via `output_config.format`.
     * Works alongside tools in the same request.
     */
    protected applyStructuredOutput( request: ModelRequest, payload: Record<string, unknown> ): void
    {
        const existing = payload.output_config && typeof payload.output_config === 'object' && !Array.isArray( payload.output_config )
            ? payload.output_config as Record<string, unknown>
            : {};

        payload.output_config = {
            ...existing,
            format : {
                type   : 'json_schema',
                schema : toJsonSchema( request.outputSchema )
            }
        };
    }

    protected formatMessagesAndSystem( request: ModelRequest ): { 
        system?  : string | Array<Record<string, unknown>>
        messages : Array<Record<string, unknown>> 
    }
    {
        const systemParts: Array<{ text: string, cacheControl?: CacheControl }> = [];
        const configSystem = request.systemPrompt ?? this.config.systemPrompt;
        const messages: Array<Record<string, unknown>> = [];

        if( configSystem )
        {
            systemParts.push( { text : configSystem } );
        }

        for( const msg of request.messages )
        {
            if( msg.role === 'system' )
            {
                systemParts.push( { text : msg.content, cacheControl : msg.cacheControl } );
                continue;
            }

            if( msg.role === 'tool' )
            {
                const toolResultContent = msg.attachments && msg.attachments.length > 0
                    ? toAnthropicBlocks( this.provider, msg.content, msg.attachments )
                    : msg.content;

                messages.push( 
                    {
                        role    : 'user',
                        content : this.#withCacheControl( 
                            [
                                {
                                    type        : 'tool_result',
                                    tool_use_id : msg.toolCallId ?? '',
                                    content     : toolResultContent
                                }
                            ], 
                            msg.cacheControl 
                        )
                    } );
                continue;
            }

            if( msg.role === 'assistant' )
            {
                const blocks: Array<Record<string, unknown>> = [];
                const anthropicMeta = msg.providerMetadata?.anthropic as { thinkingBlocks?: unknown } | undefined;

                if( Array.isArray( anthropicMeta?.thinkingBlocks ) && anthropicMeta.thinkingBlocks.length > 0 )
                {
                    for( const thinkingBlock of anthropicMeta.thinkingBlocks )
                    {
                        if( thinkingBlock && typeof thinkingBlock === 'object' )
                        {
                            blocks.push( thinkingBlock as Record<string, unknown> );
                        }
                    }
                }

                if( msg.content )
                {
                    blocks.push( { type : 'text', text : msg.content } );
                }

                if( msg.toolCalls && msg.toolCalls.length > 0 )
                {
                    for( const tc of msg.toolCalls )
                    {
                        blocks.push( 
                            {
                                type  : 'tool_use',
                                id    : tc.id,
                                name  : tc.name,
                                input : tc.arguments
                            } );
                    }
                }

                messages.push( { 
                    role    : 'assistant', 
                    content : blocks.length > 0 ? this.#withCacheControl( blocks, msg.cacheControl ) : '' 
                } );
                continue;
            }

            if( msg.attachments && msg.attachments.length > 0 )
            {
                messages.push( { 
                    role    : 'user', 
                    content : this.#withCacheControl( 
                        toAnthropicBlocks( this.provider, msg.content, msg.attachments ), 
                        msg.cacheControl 
                    ) 
                } );
                continue;
            }

            messages.push( { 
                role    : 'user', 
                content : msg.cacheControl 
                    ? this.#withCacheControl( [ { type : 'text', text : msg.content } ], msg.cacheControl ) 
                    : msg.content 
            } );
        }

        if( systemParts.length === 0 )
        {
            return { system : undefined, messages };
        }

        if( systemParts.some( ( part ) => {return part.cacheControl;} ) )
        {
            return {
                system : systemParts.map( ( part ) => 
                {
                    return {
                        type : 'text',
                        text : part.text,
                        ...( part.cacheControl ? { cache_control : this.#wireCacheControl( part.cacheControl ) } : {} )
                    };
                } ),
                messages
            };
        }

        return { system : systemParts.map( ( part ) => {return part.text;} ).join( '\n\n' ), messages };
    }

    #wireCacheControl( control: CacheControl ): Record<string, unknown>
    {
        return control.ttl ? { type : control.type, ttl : control.ttl } : { type : control.type };
    }

    /** Marks the last block of a message as a cache breakpoint. */
    #withCacheControl( 
        blocks: Array<Record<string, unknown>>, 
        control?: CacheControl 
    ): Array<Record<string, unknown>>
    {
        if( !control )
        {
            return blocks;
        }

        if( blocks.length === 0 )
        {
            throw new InvalidInputError( 'cacheControl cannot be applied to a message with no content blocks' );
        }

        const last = blocks[ blocks.length - 1 ];

        return [ ...blocks.slice( 0, -1 ), { ...last, cache_control : this.#wireCacheControl( control ) } ];
    }

    #buildHeaders( apiKey: string, request: ModelRequest ): Record<string, string>
    {
        const headers: Record<string, string> = 
            {
                'Content-Type'      : 'application/json',
                'x-api-key'         : apiKey,
                'anthropic-version' : '2023-06-01'
            };
        const beta = this.betaHeader( request );

        if( beta )
        {
            headers['anthropic-beta'] = beta;
        }

        return headers;
    }

    /** Beta flags; the extended-TTL flag is only sent when a request uses `ttl`. */
    protected betaHeader( request: ModelRequest ): string | undefined
    {
        const flags: string[] = [];

        if( request.messages.some( ( msg ) => {return msg.cacheControl?.ttl;} ) )
        {
            flags.push( 'extended-cache-ttl-2025-04-11' );
        }

        return flags.length > 0 ? flags.join( ',' ) : undefined;
    }

    protected parseUsage( rawUsage?: RawAnthropicUsage ): UsageMetrics | undefined
    {
        if( !rawUsage )
        {
            return undefined;
        }

        const inputTokens = rawUsage.input_tokens ?? 0;
        const outputTokens = rawUsage.output_tokens ?? 0;

        return {
            promptTokens                      : inputTokens,
            completionTokens                  : outputTokens,
            totalTokens                       : inputTokens + outputTokens,
            cachedPromptReadTokens            : rawUsage.cache_read_input_tokens,
            cachedPromptWriteTokens           : rawUsage.cache_creation_input_tokens,
            promptTokensInclusiveOfCacheRead  : false,
            promptTokensInclusiveOfCacheWrite : false,
            raw                               : rawUsage
        };
    }

    protected mapFinishReason( reason?: string ): ModelResponse['finishReason']
    {
        switch ( reason )
        {
            case 'end_turn':
            case 'stop_sequence':
                return 'stop';
            case 'tool_use':
                return 'tool_calls';
            case 'max_tokens':
                return 'length';
            default:
                return 'other';
        }
    }
}
