import { BaseTransport, type TransportRequestOptions } from '../providers/base.js';
import type { ModelConfig } from '../core/types.js';
import { attachmentBase64 } from '../core/multimodal.js';
import { CapabilityError, InvalidInputError, ProviderError } from '../core/error.js';
import type { GeneratedImage, ImageGenerationRequest, ImageGenerationResponse, ImageModel } from './types.js';

export const DEFAULT_GEMINI_IMAGE_MODEL = 'gemini-nano-banana-2.1';
export const DEFAULT_OPENAI_IMAGE_MODEL = 'gpt-image-1';

type GeminiUsageMetadata =
    {
        promptTokenCount?     : number
        candidatesTokenCount? : number
        totalTokenCount?      : number
        thoughtsTokenCount?   : number
        [key: string]         : unknown
    }

type GeminiImageResponsePayload =
    {
        candidates? : Array<
            {
                content? :
                    {
                        parts? : Array<
                            {
                                text?       : string
                                inlineData? : { mimeType? : string, data? : string }
                            }
                        >
                    }
            }
        >
        usageMetadata? : GeminiUsageMetadata
        modelVersion?  : string
    }

type OpenAIImageResponsePayload =
    {
        data? : Array<
            {
                b64_json?       : string
                url?            : string
                revised_prompt? : string
            }
        >
        output_format? : string
        model?         : string
        usage?         :
            {
                input_tokens?  : number
                output_tokens? : number
                total_tokens?  : number
                [key: string]  : unknown
            }
    }

function resolveMediaTransportOptions(
    request: { signal? : AbortSignal, timeoutMs? : number, retry? : false | { maxRetries? : number } },
    config: ModelConfig
): Pick<TransportRequestOptions, 'signal' | 'timeoutMs' | 'maxRetries'>
{
    return {
        signal     : request.signal,
        timeoutMs  : request.timeoutMs ?? config.timeoutMs,
        maxRetries : request.retry === false
            ? 0
            : ( request.retry?.maxRetries ?? config.maxRetries )
    };
}

function parseGeminiUsage( rawUsage: GeminiUsageMetadata | undefined ): Pick<ImageGenerationResponse, 'usage' | 'usageMissing'>
{
    if( !rawUsage )
    {
        return { usageMissing : true };
    }

    const hasPrompt = typeof rawUsage.promptTokenCount === 'number' && Number.isFinite( rawUsage.promptTokenCount );
    const hasCompletion = typeof rawUsage.candidatesTokenCount === 'number' && Number.isFinite( rawUsage.candidatesTokenCount );
    const hasTotal = typeof rawUsage.totalTokenCount === 'number' && Number.isFinite( rawUsage.totalTokenCount );

    if( !hasPrompt && !hasCompletion && !hasTotal )
    {
        return { usageMissing : true };
    }

    const promptTokens = hasPrompt ? rawUsage.promptTokenCount! : 0;
    const completionTokens = hasCompletion ? rawUsage.candidatesTokenCount! : 0;
    const totalTokens = hasTotal ? rawUsage.totalTokenCount! : promptTokens + completionTokens;

    return {
        usage : {
            promptTokens,
            completionTokens,
            totalTokens,
            ...( typeof rawUsage.thoughtsTokenCount === 'number' ? { reasoningTokens : rawUsage.thoughtsTokenCount } : {} ),
            raw : rawUsage as Record<string, unknown>
        }
    };
}

function parseOpenAIImageMime( outputFormat: string | undefined ): string
{
    if( outputFormat === 'jpeg' || outputFormat === 'jpg' ){return 'image/jpeg';}

    if( outputFormat === 'webp' ){return 'image/webp';}

    return 'image/png';
}

export class GeminiImageAdapter extends BaseTransport implements ImageModel
{
    readonly #baseUrl : string;

    constructor( config: ModelConfig )
    {
        super( {
            ...config,
            model : config.model || DEFAULT_GEMINI_IMAGE_MODEL
        } );
        this.#baseUrl = config.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
    }

    public async generate( request: ImageGenerationRequest ): Promise<ImageGenerationResponse>
    {
        const apiKey = this.getApiKey( 'GEMINI_API_KEY' );
        const modelName = this.model.startsWith( 'models/' ) ? this.model : `models/${this.model}`;
        const parts: Array<Record<string, unknown>> = [ { text : request.prompt } ];

        for( const ref of request.referenceImages ?? [] )
        {
            const base64 = attachmentBase64( ref );

            if( base64 !== undefined )
            {
                parts.push( {
                    inlineData : {
                        mimeType : ref.mimeType,
                        data     : base64
                    }
                } );
            }
            else if( ref.url )
            {
                parts.push( {
                    fileData : {
                        mimeType : ref.mimeType,
                        fileUri  : ref.url
                    }
                } );
            }
            else
            {
                throw new InvalidInputError( `[${this.provider}] Reference image has neither data nor url` );
            }
        }

        const imageConfig: Record<string, unknown> = {};

        if( request.aspectRatio )
        {
            imageConfig.aspectRatio = request.aspectRatio;
        }

        if( request.size )
        {
            imageConfig.imageSize = request.size;
        }

        const generationConfig: Record<string, unknown> =
            {
                responseModalities : [ 'IMAGE' ]
            };

        if( Object.keys( imageConfig ).length > 0 )
        {
            generationConfig.imageConfig = imageConfig;
        }

        if( request.n !== undefined )
        {
            generationConfig.candidateCount = request.n;
        }

        const payload: Record<string, unknown> =
            {
                contents : [ { role : 'user', parts } ],
                generationConfig
            };

        if( this.config.vendorOptions )
        {
            Object.assign( payload, this.config.vendorOptions );
        }

        const response = await this.request( {
            url  : `${this.#baseUrl}/${modelName}:generateContent`,
            init : {
                method  : 'POST',
                headers : {
                    'Content-Type'   : 'application/json',
                    'x-goog-api-key' : apiKey
                },
                body : JSON.stringify( payload )
            },
            ...resolveMediaTransportOptions( request, this.config )
        } );

        const data = await response.json() as GeminiImageResponsePayload;
        const images: GeneratedImage[] = [];

        for( const candidate of data.candidates ?? [] )
        {
            for( const part of candidate.content?.parts ?? [] )
            {
                if( part.inlineData?.data )
                {
                    images.push( {
                        mimeType : part.inlineData.mimeType ?? 'image/png',
                        data     : part.inlineData.data
                    } );
                }
            }
        }

        if( images.length === 0 )
        {
            throw new ProviderError( this.provider, 'Image generation response contained no image parts', 502, data );
        }

        return {
            images,
            model : data.modelVersion ?? this.model,
            ...parseGeminiUsage( data.usageMetadata ),
            raw   : data
        };
    }
}

export class OpenAIImageAdapter extends BaseTransport implements ImageModel
{
    readonly #baseUrl : string;

    constructor( config: ModelConfig )
    {
        super( {
            ...config,
            model : config.model || DEFAULT_OPENAI_IMAGE_MODEL
        } );
        this.#baseUrl = config.baseUrl ?? 'https://api.openai.com/v1';
    }

    public async generate( request: ImageGenerationRequest ): Promise<ImageGenerationResponse>
    {
        const apiKey = this.getApiKey( 'OPENAI_API_KEY' );
        const payload: Record<string, unknown> =
            {
                model  : this.model,
                prompt : request.prompt
            };

        if( request.n !== undefined )
        {
            payload.n = request.n;
        }

        if( request.size )
        {
            payload.size = request.size;
        }

        if( this.config.vendorOptions )
        {
            Object.assign( payload, this.config.vendorOptions );
        }

        const response = await this.request( {
            url  : `${this.#baseUrl}/images/generations`,
            init : {
                method  : 'POST',
                headers : {
                    'Content-Type'  : 'application/json',
                    'Authorization' : `Bearer ${apiKey}`
                },
                body : JSON.stringify( payload )
            },
            ...resolveMediaTransportOptions( request, this.config )
        } );

        const data = await response.json() as OpenAIImageResponsePayload;

        if( !Array.isArray( data.data ) )
        {
            throw new ProviderError( this.provider, 'Image generation response has no data array', 502, data );
        }

        const mimeType = parseOpenAIImageMime( data.output_format );
        const images: GeneratedImage[] = [];

        for( const item of data.data )
        {
            if( !item.b64_json && !item.url ){continue;}

            images.push( {
                mimeType,
                ...( item.b64_json ? { data : item.b64_json } : {} ),
                ...( item.url ? { url : item.url } : {} ),
                ...( item.revised_prompt ? { revisedPrompt : item.revised_prompt } : {} )
            } );
        }

        if( images.length === 0 )
        {
            throw new ProviderError( this.provider, 'Image generation response contained no images', 502, data );
        }

        const rawUsage = data.usage;
        const promptTokens = typeof rawUsage?.input_tokens === 'number' ? rawUsage.input_tokens : undefined;
        const completionTokens = typeof rawUsage?.output_tokens === 'number' ? rawUsage.output_tokens : undefined;
        const totalTokens = typeof rawUsage?.total_tokens === 'number' ? rawUsage.total_tokens : undefined;
        const hasUsage = promptTokens !== undefined || completionTokens !== undefined || totalTokens !== undefined;

        return {
            images,
            model : data.model ?? this.model,
            ...( hasUsage
                ? {
                    usage : {
                        promptTokens     : promptTokens ?? 0,
                        completionTokens : completionTokens ?? 0,
                        totalTokens      : totalTokens ?? ( ( promptTokens ?? 0 ) + ( completionTokens ?? 0 ) ),
                        raw              : rawUsage as Record<string, unknown>
                    }
                }
                : { usageMissing : true as const } ),
            raw : data
        };
    }
}

export function createImageModel( config: ModelConfig ): ImageModel
{
    const providerId = config.provider.toLowerCase();

    if( providerId === 'gemini' )
    {
        return new GeminiImageAdapter( config );
    }

    if( providerId === 'openai' )
    {
        return new OpenAIImageAdapter( config );
    }

    throw new CapabilityError( config.provider, 'imageGeneration', `Provider '${config.provider}' does not support image generation` );
}
