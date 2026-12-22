import { BaseTransport, type TransportRequestOptions } from '../providers/base.js';
import type { ModelConfig } from '../core/types.js';
import { CapabilityError, ProviderError } from '../core/error.js';
import type { SpeechFormat, SpeechModel, SpeechRequest, SpeechResponse } from './types.js';

export const DEFAULT_GEMINI_SPEECH_MODEL = 'gemini-3.8-flash-tts';
export const DEFAULT_OPENAI_SPEECH_MODEL = 'gpt-4o-mini-tts';

type GeminiSpeechUsageMetadata =
    {
        promptTokenCount?     : number
        candidatesTokenCount? : number
        totalTokenCount?      : number
        thoughtsTokenCount?   : number
        [key: string]         : unknown
    }

type GeminiSpeechResponsePayload =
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
        usageMetadata? : GeminiSpeechUsageMetadata
        modelVersion?  : string
    }

function decodeBase64( value: string ): Uint8Array
{
    const binary = atob( value );
    const bytes = new Uint8Array( binary.length );

    for( let i = 0; i < binary.length; i++ )
    {
        bytes[i] = binary.charCodeAt( i );
    }

    return bytes;
}

function formatToMimeType( format: SpeechFormat ): string
{
    if( format === 'wav' ){return 'audio/wav';}

    if( format === 'pcm' ){return 'audio/pcm';}

    if( format === 'ogg' ){return 'audio/ogg';}

    return 'audio/mpeg';
}

function resolveTransportOptions(
    request: SpeechRequest,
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

function parseGeminiUsage( rawUsage: GeminiSpeechUsageMetadata | undefined ): Pick<SpeechResponse, 'usage' | 'usageMissing'>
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

export class GeminiSpeechAdapter extends BaseTransport implements SpeechModel
{
    readonly #baseUrl : string;

    constructor( config: ModelConfig )
    {
        super( {
            ...config,
            model : config.model || DEFAULT_GEMINI_SPEECH_MODEL
        } );
        this.#baseUrl = config.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
    }

    public async synthesize( request: SpeechRequest ): Promise<SpeechResponse>
    {
        const apiKey = this.getApiKey( 'GEMINI_API_KEY' );
        const modelName = this.model.startsWith( 'models/' ) ? this.model : `models/${this.model}`;
        const generationConfig: Record<string, unknown> =
            {
                responseModalities : [ 'AUDIO' ]
            };

        if( request.voice )
        {
            generationConfig.speechConfig =
                {
                    voiceConfig :
                        {
                            prebuiltVoiceConfig :
                                {
                                    voiceName : request.voice
                                }
                        }
                };
        }

        const payload: Record<string, unknown> =
            {
                contents : [ { role : 'user', parts : [ { text : request.text } ] } ],
                generationConfig
            };

        if( request.style )
        {
            payload.systemInstruction = { parts : [ { text : request.style } ] };
        }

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
            ...resolveTransportOptions( request, this.config )
        } );

        const data = await response.json() as GeminiSpeechResponsePayload;
        let audioData: string | undefined;
        let mimeType: string | undefined;

        for( const candidate of data.candidates ?? [] )
        {
            for( const part of candidate.content?.parts ?? [] )
            {
                if( part.inlineData?.data )
                {
                    audioData = part.inlineData.data;
                    mimeType = part.inlineData.mimeType;
                    break;
                }
            }

            if( audioData !== undefined ){break;}
        }

        if( audioData === undefined )
        {
            throw new ProviderError( this.provider, 'Speech synthesis response contained no audio data', 502, data );
        }

        return {
            audio    : decodeBase64( audioData ),
            mimeType : mimeType ?? formatToMimeType( request.format ?? 'wav' ),
            model    : data.modelVersion ?? this.model,
            ...parseGeminiUsage( data.usageMetadata ),
            raw      : data
        };
    }
}

export class OpenAISpeechAdapter extends BaseTransport implements SpeechModel
{
    readonly #baseUrl : string;

    constructor( config: ModelConfig )
    {
        super( {
            ...config,
            model : config.model || DEFAULT_OPENAI_SPEECH_MODEL
        } );
        this.#baseUrl = config.baseUrl ?? 'https://api.openai.com/v1';
    }

    public async synthesize( request: SpeechRequest ): Promise<SpeechResponse>
    {
        const apiKey = this.getApiKey( 'OPENAI_API_KEY' );
        const format = request.format ?? 'mp3';
        const payload: Record<string, unknown> =
            {
                model           : this.model,
                input           : request.text,
                voice           : request.voice ?? 'alloy',
                response_format : format
            };

        if( request.style )
        {
            payload.instructions = request.style;
        }

        if( request.speed !== undefined )
        {
            payload.speed = request.speed;
        }

        if( this.config.vendorOptions )
        {
            Object.assign( payload, this.config.vendorOptions );
        }

        const response = await this.request( {
            url  : `${this.#baseUrl}/audio/speech`,
            init : {
                method  : 'POST',
                headers : {
                    'Content-Type'  : 'application/json',
                    'Authorization' : `Bearer ${apiKey}`
                },
                body : JSON.stringify( payload )
            },
            ...resolveTransportOptions( request, this.config )
        } );

        const audio = new Uint8Array( await response.arrayBuffer() );
        const contentType = response.headers.get( 'content-type' )?.split( ';' )[0]?.trim();

        return {
            audio,
            mimeType     : contentType || formatToMimeType( format ),
            model        : this.model,
            usageMissing : true
        };
    }
}

export function createSpeechModel( config: ModelConfig ): SpeechModel
{
    const providerId = config.provider.toLowerCase();

    if( providerId === 'gemini' )
    {
        return new GeminiSpeechAdapter( config );
    }

    if( providerId === 'openai' )
    {
        return new OpenAISpeechAdapter( config );
    }

    throw new CapabilityError( config.provider, 'speechSynthesis', `Provider '${config.provider}' does not support speech synthesis` );
}
