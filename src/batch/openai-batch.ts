import { InvalidInputError, ProviderError } from '../core/error.js';
import { toOpenAIParts } from '../core/multimodal.js';
import { parseToolArguments } from '../core/tool-stream.js';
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

interface RawOpenAIBatchCounts
{
    total?     : number
    completed? : number
    failed?    : number
}

interface RawOpenAIBatch
{
    id?             : string
    status?         : string
    output_file_id? : string | null
    created_at?     : number
    completed_at?   : number | null
    request_counts? : RawOpenAIBatchCounts
    [key: string]   : unknown
}

interface RawOpenAIUsage
{
    prompt_tokens?             : number
    completion_tokens?         : number
    total_tokens?              : number
    cost?                      : number
    completion_tokens_details? : { reasoning_tokens? : number }
    prompt_tokens_details?     : { cached_tokens? : number, cache_write_tokens? : number }
    [key: string]              : unknown
}

interface RawOpenAIToolCall
{
    id?       : string
    type?     : string
    function? : { name? : string, arguments? : string }
}

export class OpenAIBatchAdapter extends BaseBatchAdapter
{
    readonly #baseUrl : string;

    constructor( config: ModelConfig )
    {
        super( config );
        this.#baseUrl = config.baseUrl ?? 'https://api.openai.com/v1';
    }

    public async submit( items: BatchRequestItem[], options: BatchSubmitOptions = {} ): Promise<BatchJob>
    {
        if( items.length === 0 )
        {
            throw new InvalidInputError( 'OpenAI batch submit() requires at least one request item' );
        }

        const apiKey = this.getApiKey( 'OPENAI_API_KEY' );
        const lines = items.map( ( item ) =>
        {
            return JSON.stringify( {
                custom_id : item.customId,
                method    : 'POST',
                url       : '/v1/chat/completions',
                body      : this.#buildChatBody( item.request )
            } );
        } );

        const form = new FormData();
        form.append( 'purpose', 'batch' );
        form.append( 'file', new Blob( [ lines.join( '\n' ) ], { type : 'application/jsonl' } ), 'batch.jsonl' );

        const uploadResponse = await this.request( {
            url : `${this.#baseUrl}/files`,
            init :
                {
                    method  : 'POST',
                    headers : { 'Authorization' : `Bearer ${apiKey}` },
                    body    : form
                },
            signal    : options.signal,
            timeoutMs : options.timeoutMs
        } );

        const uploaded = await uploadResponse.json() as { id? : string };

        if( !uploaded.id )
        {
            throw new ProviderError( this.provider, 'OpenAI batch file upload returned no file id', uploadResponse.status );
        }

        const batchPayload: Record<string, unknown> =
            {
                input_file_id     : uploaded.id,
                endpoint          : '/v1/chat/completions',
                completion_window : '24h'
            };

        if( options.metadata )
        {
            batchPayload.metadata = options.metadata;
        }

        const batchResponse = await this.request( {
            url : `${this.#baseUrl}/batches`,
            init :
                {
                    method : 'POST',
                    headers :
                        {
                            'Content-Type'  : 'application/json',
                            'Authorization' : `Bearer ${apiKey}`
                        },
                    body : JSON.stringify( batchPayload )
                },
            signal    : options.signal,
            timeoutMs : options.timeoutMs
        } );

        return this.#mapJob( await batchResponse.json() as RawOpenAIBatch );
    }

    public async status( jobId: string, options: BatchCallOptions = {} ): Promise<BatchJob>
    {
        const apiKey = this.getApiKey( 'OPENAI_API_KEY' );
        const response = await this.request( {
            url : `${this.#baseUrl}/batches/${encodeURIComponent( jobId )}`,
            init :
                {
                    method  : 'GET',
                    headers : { 'Authorization' : `Bearer ${apiKey}` }
                },
            signal    : options.signal,
            timeoutMs : options.timeoutMs
        } );

        return this.#mapJob( await response.json() as RawOpenAIBatch );
    }

    public async* results( jobOrId: string | BatchJob, options: BatchCallOptions = {} ): AsyncIterable<BatchResultItem>
    {
        const job = typeof jobOrId === 'string'
            ? await this.status( jobOrId, options )
            : ( jobOrId.outputFileId ? jobOrId : await this.status( jobOrId.id, options ) );

        if( !job.outputFileId )
        {
            throw new ProviderError( this.provider, `OpenAI batch '${job.id}' has no outputFileId`, 400 );
        }

        const apiKey = this.getApiKey( 'OPENAI_API_KEY' );
        const response = await this.request( {
            url : `${this.#baseUrl}/files/${encodeURIComponent( job.outputFileId )}/content`,
            init :
                {
                    method  : 'GET',
                    headers : { 'Authorization' : `Bearer ${apiKey}` }
                },
            signal    : options.signal,
            timeoutMs : options.timeoutMs
        } );

        for await ( const entry of this.decodeNDJSONBody( response.body, response.status ) )
        {
            const customId = typeof entry.custom_id === 'string' ? entry.custom_id : '';
            const rawError = entry.error as Record<string, unknown> | null | undefined;
            const rawResp = entry.response as { status_code? : number, body? : Record<string, unknown> } | undefined;

            if( rawError )
            {
                yield {
                    customId,
                    error :
                        {
                            message : typeof rawError.message === 'string' ? rawError.message : 'Batch request failed',
                            code    : typeof rawError.code === 'string' || typeof rawError.code === 'number' ? rawError.code : undefined,
                            raw     : entry
                        }
                };
                continue;
            }

            if( !rawResp || ( rawResp.status_code !== undefined && rawResp.status_code >= 400 ) )
            {
                const errBody = rawResp?.body?.error as Record<string, unknown> | undefined;

                yield {
                    customId,
                    error :
                        {
                            message : typeof errBody?.message === 'string' ? errBody.message : `HTTP ${rawResp?.status_code ?? 500}`,
                            code    : typeof errBody?.code === 'string' || typeof errBody?.code === 'number' ? errBody.code : rawResp?.status_code,
                            raw     : entry
                        }
                };
                continue;
            }

            yield {
                customId,
                response : this.#parseResponseBody( rawResp.body ?? {} )
            };
        }
    }

    public async cancel( jobId: string, options: BatchCallOptions = {} ): Promise<BatchJob>
    {
        const apiKey = this.getApiKey( 'OPENAI_API_KEY' );
        const response = await this.request( {
            url : `${this.#baseUrl}/batches/${encodeURIComponent( jobId )}/cancel`,
            init :
                {
                    method  : 'POST',
                    headers : { 'Authorization' : `Bearer ${apiKey}` }
                },
            signal    : options.signal,
            timeoutMs : options.timeoutMs
        } );

        return this.#mapJob( await response.json() as RawOpenAIBatch );
    }

    #buildChatBody( request: ModelRequest ): Record<string, unknown>
    {
        const messages: Array<Record<string, unknown>> = [];
        const sysPrompt = request.systemPrompt ?? this.config.systemPrompt;

        if( sysPrompt )
        {
            messages.push( { role : 'system', content : sysPrompt } );
        }

        for( const msg of request.messages )
        {
            if( msg.role === 'tool' )
            {
                messages.push( {
                    role         : 'tool',
                    content      : msg.content,
                    tool_call_id : msg.toolCallId
                } );
                continue;
            }

            if( msg.attachments && msg.attachments.length > 0 )
            {
                messages.push( {
                    role    : msg.role,
                    content : toOpenAIParts( this.provider, msg.content, msg.attachments )
                } );
                continue;
            }

            const formatted: Record<string, unknown> = { role : msg.role, content : msg.content };

            if( msg.name ){formatted.name = msg.name;}

            if( msg.toolCalls && msg.toolCalls.length > 0 )
            {
                formatted.tool_calls = msg.toolCalls.map( ( tc ) =>
                {
                    return {
                        id       : tc.id,
                        type     : 'function',
                        function : { name : tc.name, arguments : JSON.stringify( tc.arguments ) }
                    };
                } );
            }

            messages.push( formatted );
        }

        const body: Record<string, unknown> = { model : this.model, messages };
        const temperature = request.temperature ?? this.config.temperature;
        const maxTokens = request.maxTokens ?? this.config.maxTokens;
        const topP = this.config.topP;

        if( temperature !== undefined ){body.temperature = temperature;}

        if( topP !== undefined ){body.top_p = topP;}

        if( maxTokens !== undefined )
        {
            const key = /^(?:o\d|gpt-5|gpt-6)/i.test( this.model ) ? 'max_completion_tokens' : 'max_tokens';
            body[key] = maxTokens;
        }

        if( request.tools && request.tools.length > 0 )
        {
            body.tools = request.tools.map( ( tool ) =>
            {
                return {
                    type     : 'function',
                    function : { name : tool.name, description : tool.description, parameters : tool.parameters }
                };
            } );
        }

        if( request.toolChoice )
        {
            body.tool_choice = typeof request.toolChoice === 'string'
                ? request.toolChoice
                : { type : 'function', function : { name : request.toolChoice.name } };
        }

        if( this.config.vendorOptions ){Object.assign( body, this.config.vendorOptions );}

        if( request.rawOptions ){Object.assign( body, request.rawOptions );}

        return body;
    }

    #parseResponseBody( body: Record<string, unknown> ): ModelResponse
    {
        const choices = Array.isArray( body.choices ) ? body.choices as Array<Record<string, unknown>> : [];
        const choice = choices[0];
        const message = ( choice?.message ?? {} ) as Record<string, unknown>;
        const rawToolCalls = Array.isArray( message.tool_calls ) ? message.tool_calls as RawOpenAIToolCall[] : [];
        const toolCalls: ToolCall[] = [];

        for( const tc of rawToolCalls )
        {
            if( tc.type === 'function' && tc.function )
            {
                const name = tc.function.name ?? '';
                toolCalls.push( {
                    id        : tc.id ?? '',
                    name,
                    arguments : parseToolArguments( this.provider, name, tc.function.arguments )
                } );
            }
        }

        const usage = this.#parseUsage(
            body.usage as RawOpenAIUsage | undefined,
            typeof body.service_tier === 'string' ? body.service_tier : undefined
        );
        const reasoning = typeof message.reasoning_content === 'string'
            ? message.reasoning_content
            : ( typeof message.reasoning === 'string' ? message.reasoning : undefined );

        return {
            content          : typeof message.content === 'string' ? message.content : '',
            role             : 'assistant',
            toolCalls        : toolCalls.length > 0 ? toolCalls : undefined,
            reasoningContent : reasoning,
            usage,
            usageMissing     : usage ? undefined : true,
            model            : typeof body.model === 'string' ? body.model : undefined,
            finishReason     : this.#mapFinishReason( typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined ),
            raw              : body
        };
    }

    #parseUsage( rawUsage?: RawOpenAIUsage, serviceTier?: string ): UsageMetrics | undefined
    {
        if( !rawUsage ){return undefined;}

        const usage: UsageMetrics =
            {
                promptTokens                      : rawUsage.prompt_tokens ?? 0,
                completionTokens                  : rawUsage.completion_tokens ?? 0,
                totalTokens                       : rawUsage.total_tokens ?? ( ( rawUsage.prompt_tokens ?? 0 ) + ( rawUsage.completion_tokens ?? 0 ) ),
                reasoningTokens                   : rawUsage.completion_tokens_details?.reasoning_tokens,
                cachedPromptReadTokens            : rawUsage.prompt_tokens_details?.cached_tokens,
                cachedPromptWriteTokens           : rawUsage.prompt_tokens_details?.cache_write_tokens,
                promptTokensInclusiveOfCacheRead  : true,
                promptTokensInclusiveOfCacheWrite : true,
                raw                               : rawUsage
            };

        if( typeof rawUsage.cost === 'number' && Number.isFinite( rawUsage.cost ) && rawUsage.cost >= 0 )
        {
            usage.reportedCostUSD = rawUsage.cost;
        }

        if( serviceTier && serviceTier.length > 0 )
        {
            usage.serviceTier = serviceTier;
        }

        return usage;
    }

    #mapFinishReason( reason?: string ): ModelResponse['finishReason']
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

    #mapStatus( status?: string ): BatchStatus
    {
        switch ( status )
        {
            case 'validating':
                return 'pending';
            case 'in_progress':
            case 'finalizing':
                return 'running';
            case 'completed':
                return 'completed';
            case 'failed':
                return 'failed';
            case 'cancelling':
            case 'cancelled':
                return 'cancelled';
            case 'expired':
                return 'expired';
            default:
                return 'running';
        }
    }

    #mapJob( data: RawOpenAIBatch ): BatchJob
    {
        return {
            id            : data.id ?? '',
            provider      : this.provider,
            model         : this.model,
            status        : this.#mapStatus( data.status ),
            requestCounts : this.normalizeCounts(
                data.request_counts?.total,
                data.request_counts?.completed,
                data.request_counts?.failed
            ),
            outputFileId : typeof data.output_file_id === 'string' ? data.output_file_id : undefined,
            createdAt    : typeof data.created_at === 'number' ? new Date( data.created_at * 1000 ).toISOString() : undefined,
            completedAt  : typeof data.completed_at === 'number' ? new Date( data.completed_at * 1000 ).toISOString() : undefined,
            raw          : data
        };
    }
}

export function createOpenAIBatchModel( config: ModelConfig ): OpenAIBatchAdapter
{
    return new OpenAIBatchAdapter( config );
}
