import { InvalidInputError } from '../core/error.js';
import { toGeminiParts } from '../core/multimodal.js';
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

interface RawGeminiPart
{
    text?             : string
    thought?          : boolean
    thoughtSignature? : string
    functionCall?     : { name? : string, args? : Record<string, unknown> }
    functionResponse? : { name? : string, response? : Record<string, unknown> }
}

interface RawGeminiUsage
{
    promptTokenCount?             : number
    candidatesTokenCount?         : number
    totalTokenCount?              : number
    cachedContentTokenCount?      : number
    cacheCreationTokenCount?      : number
    cachedContentWriteTokenCount? : number
    thoughtsTokenCount?           : number
    toolUsePromptTokenCount?      : number
    serviceTier?                  : string
    [key: string]                 : unknown
}

interface RawGeminiInlinedEntry
{
    metadata? : { key? : string }
    error?    : { message? : string, code? : number | string }
    response? : Record<string, unknown>
}

interface RawGeminiOperation
{
    name?     : string
    done?     : boolean
    error?    : { message? : string, code? : number | string }
    metadata? :
        {
            state?      : string
            createTime? : string
            endTime?    : string
            batchStats? : { requestCount? : string | number, successfulRequestCount? : string | number, failedRequestCount? : string | number }
            output?     : { inlinedResponses? : { inlinedResponses? : RawGeminiInlinedEntry[] } | RawGeminiInlinedEntry[] }
        }
    response? :
        {
            inlinedResponses? : { inlinedResponses? : RawGeminiInlinedEntry[] } | RawGeminiInlinedEntry[]
        }
    [key: string] : unknown
}

export class GeminiBatchAdapter extends BaseBatchAdapter
{
    readonly #baseUrl : string;

    constructor( config: ModelConfig )
    {
        super( config );
        this.#baseUrl = config.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
    }

    public async submit( items: BatchRequestItem[], options: BatchSubmitOptions = {} ): Promise<BatchJob>
    {
        if( items.length === 0 )
        {
            throw new InvalidInputError( 'Gemini batch submit() requires at least one request item' );
        }

        const apiKey = this.getApiKey( 'GEMINI_API_KEY' );
        const modelName = this.model.startsWith( 'models/' ) ? this.model : `models/${this.model}`;
        const payload =
            {
                batch :
                    {
                        displayName : options.metadata?.displayName ?? `batch-${this.model}`,
                        inputConfig :
                            {
                                requests :
                                    {
                                        requests : items.map( ( item ) =>
                                        {
                                            return {
                                                request  : this.#buildGenerateRequest( item.request ),
                                                metadata : { key : item.customId }
                                            };
                                        } )
                                    }
                            }
                    }
            };

        const response = await this.request( {
            url : `${this.#baseUrl}/${modelName}:batchGenerateContent`,
            init :
                {
                    method : 'POST',
                    headers :
                        {
                            'Content-Type'   : 'application/json',
                            'x-goog-api-key' : apiKey
                        },
                    body : JSON.stringify( payload )
                },
            signal    : options.signal,
            timeoutMs : options.timeoutMs
        } );

        return this.#mapJob( await response.json() as RawGeminiOperation );
    }

    public async status( jobId: string, options: BatchCallOptions = {} ): Promise<BatchJob>
    {
        const apiKey = this.getApiKey( 'GEMINI_API_KEY' );
        const response = await this.request( {
            url : `${this.#baseUrl}/${jobId}`,
            init :
                {
                    method  : 'GET',
                    headers : { 'x-goog-api-key' : apiKey }
                },
            signal    : options.signal,
            timeoutMs : options.timeoutMs
        } );

        return this.#mapJob( await response.json() as RawGeminiOperation );
    }

    public async* results( jobOrId: string | BatchJob, options: BatchCallOptions = {} ): AsyncIterable<BatchResultItem>
    {
        let raw = typeof jobOrId === 'string' ? undefined : jobOrId.raw as RawGeminiOperation | undefined;

        if( !raw || this.#extractInlinedResponses( raw ) === undefined )
        {
            const id = typeof jobOrId === 'string' ? jobOrId : jobOrId.id;
            const job = await this.status( id, options );
            raw = job.raw as RawGeminiOperation | undefined;
        }

        const entries = raw ? ( this.#extractInlinedResponses( raw ) ?? [] ) : [];

        for( let i = 0; i < entries.length; i++ )
        {
            const entry = entries[i];
            const customId = entry.metadata?.key ?? String( i );

            if( entry.error )
            {
                yield {
                    customId,
                    error :
                        {
                            message : entry.error.message ?? 'Gemini batch item failed',
                            code    : entry.error.code,
                            raw     : entry
                        }
                };
                continue;
            }

            yield {
                customId,
                response : this.#parseResponse( entry.response ?? {} )
            };
        }
    }

    public async cancel( jobId: string, options: BatchCallOptions = {} ): Promise<BatchJob>
    {
        const apiKey = this.getApiKey( 'GEMINI_API_KEY' );
        const response = await this.request( {
            url : `${this.#baseUrl}/${jobId}:cancel`,
            init :
                {
                    method  : 'POST',
                    headers : { 'x-goog-api-key' : apiKey }
                },
            signal    : options.signal,
            timeoutMs : options.timeoutMs
        } );

        const data = await response.json().catch( () => {return {};} ) as RawGeminiOperation;
        const job = this.#mapJob( data );

        return {
            ...job,
            id     : job.id || jobId,
            status : data.metadata?.state || data.done ? job.status : 'cancelled'
        };
    }

    #extractInlinedResponses( raw: RawGeminiOperation ): RawGeminiInlinedEntry[] | undefined
    {
        const candidate = raw.response?.inlinedResponses ?? raw.metadata?.output?.inlinedResponses;

        if( !candidate ){return undefined;}

        if( Array.isArray( candidate ) ){return candidate;}

        return candidate.inlinedResponses;
    }

    #buildGenerateRequest( request: ModelRequest ): Record<string, unknown>
    {
        const systemParts: Array<{ text : string }> = [];
        const contents: Array<Record<string, unknown>> = [];

        if( request.systemPrompt ?? this.config.systemPrompt )
        {
            systemParts.push( { text : ( request.systemPrompt ?? this.config.systemPrompt )! } );
        }

        for( const msg of request.messages )
        {
            if( msg.role === 'system' )
            {
                systemParts.push( { text : msg.content } );
                continue;
            }

            if( msg.role === 'tool' )
            {
                contents.push( {
                    role : 'user',
                    parts :
                        [
                            {
                                functionResponse :
                                    {
                                        name     : msg.name ?? msg.toolCallId ?? 'unknown',
                                        response : { result : msg.content }
                                    }
                            }
                        ]
                } );
                continue;
            }

            const parts: RawGeminiPart[] = [];

            if( msg.content ){parts.push( { text : msg.content } );}

            if( msg.attachments && msg.attachments.length > 0 )
            {
                parts.push( ...toGeminiParts( this.provider, msg.attachments ) as RawGeminiPart[] );
            }

            contents.push( {
                role : msg.role === 'assistant' ? 'model' : 'user',
                parts
            } );
        }

        const payload: Record<string, unknown> = { contents };

        if( systemParts.length > 0 )
        {
            payload.systemInstruction = { parts : systemParts };
        }

        const generationConfig: Record<string, unknown> = {};
        const temperature = request.temperature ?? this.config.temperature;
        const maxTokens = request.maxTokens ?? this.config.maxTokens;

        if( temperature !== undefined ){generationConfig.temperature = temperature;}

        if( this.config.topP !== undefined ){generationConfig.topP = this.config.topP;}

        if( maxTokens !== undefined ){generationConfig.maxOutputTokens = maxTokens;}

        if( Object.keys( generationConfig ).length > 0 )
        {
            payload.generationConfig = generationConfig;
        }

        if( request.tools && request.tools.length > 0 )
        {
            payload.tools =
                [
                    {
                        functionDeclarations : request.tools.map( ( tool ) =>
                        {
                            return {
                                name        : tool.name,
                                description : tool.description,
                                parameters  : tool.parameters
                            };
                        } )
                    }
                ];
        }

        if( this.config.vendorOptions ){Object.assign( payload, this.config.vendorOptions );}

        if( request.rawOptions ){Object.assign( payload, request.rawOptions );}

        return payload;
    }

    #parseResponse( data: Record<string, unknown> ): ModelResponse
    {
        const candidates = Array.isArray( data.candidates ) ? data.candidates as Array<Record<string, unknown>> : [];
        const candidate = candidates[0];
        const parts = Array.isArray( ( candidate?.content as Record<string, unknown> | undefined )?.parts )
            ? ( ( candidate!.content as Record<string, unknown> ).parts as RawGeminiPart[] )
            : [];
        let content = '';
        let reasoningContent = '';
        const toolCalls: ToolCall[] = [];

        for( const part of parts )
        {
            if( part.thought === true && typeof part.text === 'string' )
            {
                reasoningContent += part.text;
            }
            else if( typeof part.text === 'string' )
            {
                content += part.text;
            }
            else if( part.functionCall )
            {
                const name = part.functionCall.name ?? '';
                toolCalls.push( {
                    id        : `call_${name}_${toolCalls.length}`,
                    name,
                    arguments : part.functionCall.args ?? {}
                } );
            }
        }

        const usage = this.#parseUsage( data.usageMetadata as RawGeminiUsage | undefined );

        return {
            content,
            role             : 'assistant',
            toolCalls        : toolCalls.length > 0 ? toolCalls : undefined,
            reasoningContent : reasoningContent.length > 0 ? reasoningContent : undefined,
            usage,
            usageMissing     : usage ? undefined : true,
            model            : typeof data.modelVersion === 'string' ? data.modelVersion : undefined,
            finishReason     : toolCalls.length > 0
                ? 'tool_calls'
                : this.#mapFinishReason( typeof candidate?.finishReason === 'string' ? candidate.finishReason : undefined ),
            raw : data
        };
    }

    #parseUsage( rawUsage?: RawGeminiUsage ): UsageMetrics | undefined
    {
        if( !rawUsage ){return undefined;}

        const promptTokens = rawUsage.promptTokenCount ?? 0;
        const completionTokens = rawUsage.candidatesTokenCount ?? 0;
        const totalTokens = rawUsage.totalTokenCount ?? ( promptTokens + completionTokens );
        const thoughts = Number( rawUsage.thoughtsTokenCount ?? 0 );
        const cacheWriteRaw = rawUsage.cacheCreationTokenCount ?? rawUsage.cachedContentWriteTokenCount;

        return {
            promptTokens,
            completionTokens,
            totalTokens,
            reasoningTokens                   : Number.isFinite( thoughts ) && thoughts > 0 ? thoughts : undefined,
            cachedPromptReadTokens            : rawUsage.cachedContentTokenCount,
            ...( typeof cacheWriteRaw === 'number' && Number.isFinite( cacheWriteRaw ) ? { cachedPromptWriteTokens : cacheWriteRaw } : {} ),
            ...( typeof rawUsage.serviceTier === 'string' && rawUsage.serviceTier.length > 0 ? { serviceTier : rawUsage.serviceTier } : {} ),
            promptTokensInclusiveOfCacheRead  : true,
            promptTokensInclusiveOfCacheWrite : true,
            raw                               : rawUsage
        };
    }

    #mapFinishReason( reason?: string ): ModelResponse['finishReason']
    {
        switch ( reason )
        {
            case 'STOP':
                return 'stop';
            case 'MAX_TOKENS':
                return 'length';
            case 'SAFETY':
            case 'RECITATION':
                return 'content_filter';
            default:
                return 'other';
        }
    }

    #mapStatus( data: RawGeminiOperation ): BatchStatus
    {
        const state = data.metadata?.state;

        if( data.done )
        {
            if( data.error || state === 'JOB_STATE_FAILED' ){return 'failed';}

            if( state === 'JOB_STATE_CANCELLED' ){return 'cancelled';}

            if( state === 'JOB_STATE_EXPIRED' ){return 'expired';}

            return 'completed';
        }

        switch ( state )
        {
            case 'JOB_STATE_PENDING':
            case 'JOB_STATE_QUEUED':
                return 'pending';
            case 'JOB_STATE_SUCCEEDED':
                return 'completed';
            case 'JOB_STATE_FAILED':
                return 'failed';
            case 'JOB_STATE_CANCELLED':
                return 'cancelled';
            case 'JOB_STATE_EXPIRED':
                return 'expired';
            default:
                return 'running';
        }
    }

    #mapJob( data: RawGeminiOperation ): BatchJob
    {
        const stats = data.metadata?.batchStats;
        const toNum = ( v: string | number | undefined ): number | undefined =>
        {
            if( v === undefined ){return undefined;}

            const n = Number( v );

            return Number.isFinite( n ) ? n : undefined;
        };

        return {
            id            : data.name ?? '',
            provider      : this.provider,
            model         : this.model,
            status        : this.#mapStatus( data ),
            requestCounts : this.normalizeCounts(
                toNum( stats?.requestCount ),
                toNum( stats?.successfulRequestCount ),
                toNum( stats?.failedRequestCount )
            ),
            createdAt   : data.metadata?.createTime,
            completedAt : data.metadata?.endTime,
            raw         : data
        };
    }
}

export function createGeminiBatchModel( config: ModelConfig ): GeminiBatchAdapter
{
    return new GeminiBatchAdapter( config );
}
