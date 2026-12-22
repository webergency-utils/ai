import { InvalidInputError, ProviderError } from '../core/error.js';
import { toAnthropicBlocks } from '../core/multimodal.js';
import type { ModelConfig, ModelRequest, ModelResponse, ToolCall, UsageMetrics } from '../core/types.js';
import { BaseBatchAdapter } from './base.js';
import type {
    BatchCallOptions,
    BatchJob,
    BatchRequestItem,
    BatchResultItem,
    BatchStatus,
    BatchSubmitOptions
} from './types.js';

interface RawAnthropicBatchCounts
{
    processing? : number
    succeeded?  : number
    errored?    : number
    canceled?   : number
    expired?    : number
}

interface RawAnthropicBatch
{
    id?                : string
    processing_status? : string
    request_counts?    : RawAnthropicBatchCounts
    results_url?       : string | null
    created_at?        : string
    ended_at?          : string | null
    [key: string]      : unknown
}

interface RawAnthropicUsage
{
    input_tokens?                : number
    output_tokens?               : number
    cache_creation_input_tokens? : number
    cache_read_input_tokens?     : number
    [key: string]                : unknown
}

interface RawAnthropicContentBlock
{
    type      : string
    text?     : string
    thinking? : string
    id?       : string
    name?     : string
    input?    : Record<string, unknown>
}

export class AnthropicBatchAdapter extends BaseBatchAdapter
{
    readonly #baseUrl : string;

    constructor( config: ModelConfig )
    {
        super( config );
        this.#baseUrl = config.baseUrl ?? 'https://api.anthropic.com/v1';
    }

    public async submit( items: BatchRequestItem[], options: BatchSubmitOptions = {} ): Promise<BatchJob>
    {
        if( items.length === 0 )
        {
            throw new InvalidInputError( 'Anthropic batch submit() requires at least one request item' );
        }

        const apiKey = this.getApiKey( 'ANTHROPIC_API_KEY' );
        const payload =
            {
                requests : items.map( ( item ) =>
                {
                    return {
                        custom_id : item.customId,
                        params    : this.#buildMessageParams( item.request )
                    };
                } )
            };

        const response = await this.request( {
            url : `${this.#baseUrl}/messages/batches`,
            init :
                {
                    method  : 'POST',
                    headers : this.#buildHeaders( apiKey, true ),
                    body    : JSON.stringify( payload )
                },
            signal    : options.signal,
            timeoutMs : options.timeoutMs
        } );

        return this.#mapJob( await response.json() as RawAnthropicBatch );
    }

    public async status( jobId: string, options: BatchCallOptions = {} ): Promise<BatchJob>
    {
        const apiKey = this.getApiKey( 'ANTHROPIC_API_KEY' );
        const response = await this.request( {
            url : `${this.#baseUrl}/messages/batches/${encodeURIComponent( jobId )}`,
            init :
                {
                    method  : 'GET',
                    headers : this.#buildHeaders( apiKey, false )
                },
            signal    : options.signal,
            timeoutMs : options.timeoutMs
        } );

        return this.#mapJob( await response.json() as RawAnthropicBatch );
    }

    public async* results( jobOrId: string | BatchJob, options: BatchCallOptions = {} ): AsyncIterable<BatchResultItem>
    {
        const job = typeof jobOrId === 'string'
            ? await this.status( jobOrId, options )
            : ( jobOrId.resultsUrl ? jobOrId : await this.status( jobOrId.id, options ) );

        if( !job.resultsUrl )
        {
            throw new ProviderError( this.provider, `Anthropic batch '${job.id}' has no resultsUrl`, 400 );
        }

        const apiKey = this.getApiKey( 'ANTHROPIC_API_KEY' );
        const response = await this.request( {
            url : job.resultsUrl,
            init :
                {
                    method  : 'GET',
                    headers : this.#buildHeaders( apiKey, false )
                },
            signal    : options.signal,
            timeoutMs : options.timeoutMs
        } );

        for await ( const entry of this.decodeNDJSONBody( response.body, response.status ) )
        {
            const customId = typeof entry.custom_id === 'string' ? entry.custom_id : '';
            const result = entry.result as Record<string, unknown> | undefined;
            const resultType = typeof result?.type === 'string' ? result.type : undefined;

            if( resultType === 'succeeded' && result?.message && typeof result.message === 'object' )
            {
                yield {
                    customId,
                    response : this.#parseMessage( result.message as Record<string, unknown> )
                };
                continue;
            }

            const errObj = ( result?.error as Record<string, unknown> | undefined )?.error as Record<string, unknown> | undefined;
            const message = typeof errObj?.message === 'string'
                ? errObj.message
                : `Anthropic batch item ended with status '${resultType ?? 'unknown'}'`;

            yield {
                customId,
                error :
                    {
                        message,
                        code : typeof errObj?.type === 'string' ? errObj.type : resultType,
                        raw  : entry
                    }
            };
        }
    }

    public async cancel( jobId: string, options: BatchCallOptions = {} ): Promise<BatchJob>
    {
        const apiKey = this.getApiKey( 'ANTHROPIC_API_KEY' );
        const response = await this.request( {
            url : `${this.#baseUrl}/messages/batches/${encodeURIComponent( jobId )}/cancel`,
            init :
                {
                    method  : 'POST',
                    headers : this.#buildHeaders( apiKey, false )
                },
            signal    : options.signal,
            timeoutMs : options.timeoutMs
        } );

        return this.#mapJob( await response.json() as RawAnthropicBatch );
    }

    #buildHeaders( apiKey: string, includeContentType: boolean ): Record<string, string>
    {
        const headers: Record<string, string> =
            {
                'x-api-key'         : apiKey,
                'anthropic-version' : '2023-06-01'
            };

        if( includeContentType )
        {
            headers['Content-Type'] = 'application/json';
        }

        return headers;
    }

    #buildMessageParams( request: ModelRequest ): Record<string, unknown>
    {
        const systemParts: string[] = [];
        const messages: Array<Record<string, unknown>> = [];

        if( request.systemPrompt ?? this.config.systemPrompt )
        {
            systemParts.push( ( request.systemPrompt ?? this.config.systemPrompt )! );
        }

        for( const msg of request.messages )
        {
            if( msg.role === 'system' )
            {
                systemParts.push( msg.content );
                continue;
            }

            if( msg.role === 'tool' )
            {
                messages.push( {
                    role : 'user',
                    content :
                        [
                            {
                                type        : 'tool_result',
                                tool_use_id : msg.toolCallId,
                                content     : msg.content
                            }
                        ]
                } );
                continue;
            }

            if( msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0 )
            {
                const blocks: Array<Record<string, unknown>> = [];

                if( msg.content ){blocks.push( { type : 'text', text : msg.content } );}

                for( const tc of msg.toolCalls )
                {
                    blocks.push( { type : 'tool_use', id : tc.id, name : tc.name, input : tc.arguments } );
                }

                messages.push( { role : 'assistant', content : blocks } );
                continue;
            }

            if( msg.attachments && msg.attachments.length > 0 )
            {
                messages.push( {
                    role    : 'user',
                    content : toAnthropicBlocks( this.provider, msg.content, msg.attachments )
                } );
                continue;
            }

            messages.push( { role : msg.role, content : msg.content } );
        }

        const params: Record<string, unknown> =
            {
                model      : this.model,
                max_tokens : request.maxTokens ?? this.config.maxTokens ?? 4096,
                messages
            };

        if( systemParts.length > 0 ){params.system = systemParts.join( '\n\n' );}

        const temperature = request.temperature ?? this.config.temperature;

        if( temperature !== undefined ){params.temperature = temperature;}

        if( this.config.topP !== undefined ){params.top_p = this.config.topP;}

        if( request.tools && request.tools.length > 0 )
        {
            params.tools = request.tools.map( ( tool ) =>
            {
                return {
                    name         : tool.name,
                    description  : tool.description,
                    input_schema : tool.parameters
                };
            } );
        }

        if( this.config.vendorOptions ){Object.assign( params, this.config.vendorOptions );}

        if( request.rawOptions ){Object.assign( params, request.rawOptions );}

        return params;
    }

    #parseMessage( message: Record<string, unknown> ): ModelResponse
    {
        const blocks = Array.isArray( message.content ) ? message.content as RawAnthropicContentBlock[] : [];
        let content = '';
        let reasoningContent = '';
        const toolCalls: ToolCall[] = [];

        for( const block of blocks )
        {
            if( block.type === 'text' && typeof block.text === 'string' )
            {
                content += block.text;
            }
            else if( block.type === 'thinking' && typeof block.thinking === 'string' )
            {
                reasoningContent += block.thinking;
            }
            else if( block.type === 'tool_use' )
            {
                toolCalls.push( {
                    id        : block.id ?? '',
                    name      : block.name ?? '',
                    arguments : block.input ?? {}
                } );
            }
        }

        const usage = this.#parseUsage( message.usage as RawAnthropicUsage | undefined );

        return {
            content,
            role             : 'assistant',
            toolCalls        : toolCalls.length > 0 ? toolCalls : undefined,
            reasoningContent : reasoningContent.length > 0 ? reasoningContent : undefined,
            usage,
            usageMissing     : usage ? undefined : true,
            model            : typeof message.model === 'string' ? message.model : undefined,
            finishReason     : this.#mapFinishReason( typeof message.stop_reason === 'string' ? message.stop_reason : undefined ),
            raw              : message
        };
    }

    #parseUsage( rawUsage?: RawAnthropicUsage ): UsageMetrics | undefined
    {
        if( !rawUsage ){return undefined;}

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

    #mapFinishReason( reason?: string ): ModelResponse['finishReason']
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

    #mapStatus( data: RawAnthropicBatch ): BatchStatus
    {
        if( data.processing_status === 'in_progress' )
        {
            return 'running';
        }

        if( data.processing_status === 'canceling' )
        {
            return 'cancelled';
        }

        const counts = data.request_counts;

        if( data.processing_status === 'ended' && counts )
        {
            const succeeded = counts.succeeded ?? 0;
            const errored = counts.errored ?? 0;
            const canceled = counts.canceled ?? 0;
            const expired = counts.expired ?? 0;

            if( succeeded === 0 && expired > 0 && errored === 0 && canceled === 0 ){return 'expired';}

            if( succeeded === 0 && canceled > 0 && errored === 0 ){return 'cancelled';}

            if( succeeded === 0 && errored > 0 ){return 'failed';}
        }

        return 'completed';
    }

    #mapJob( data: RawAnthropicBatch ): BatchJob
    {
        const counts = data.request_counts;
        const total = counts
            ? ( counts.processing ?? 0 ) + ( counts.succeeded ?? 0 ) + ( counts.errored ?? 0 ) + ( counts.canceled ?? 0 ) + ( counts.expired ?? 0 )
            : undefined;
        const failed = counts ? ( counts.errored ?? 0 ) + ( counts.canceled ?? 0 ) + ( counts.expired ?? 0 ) : undefined;

        return {
            id            : data.id ?? '',
            provider      : this.provider,
            model         : this.model,
            status        : this.#mapStatus( data ),
            requestCounts : this.normalizeCounts( total, counts?.succeeded, failed ),
            resultsUrl    : typeof data.results_url === 'string' ? data.results_url : undefined,
            createdAt     : data.created_at,
            completedAt   : typeof data.ended_at === 'string' ? data.ended_at : undefined,
            raw           : data
        };
    }
}

export function createAnthropicBatchModel( config: ModelConfig ): AnthropicBatchAdapter
{
    return new AnthropicBatchAdapter( config );
}
