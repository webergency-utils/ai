import type { MessageAttachment, UsageMetrics } from '../core/types.js';

export type ImageGenerationRequest =
    {
        prompt           : string
        n?               : number
        aspectRatio?     : string
        size?            : string
        referenceImages? : MessageAttachment[]
        signal?          : AbortSignal
        timeoutMs?       : number
        retry?           : false | { maxRetries? : number }
    }

export type GeneratedImage =
    {
        mimeType       : string
        data?          : string
        url?           : string
        revisedPrompt? : string
    }

export type ImageGenerationResponse =
    {
        images        : GeneratedImage[]
        model         : string
        usage?        : UsageMetrics
        usageMissing? : true
        raw?          : unknown
    }

export type ImageModel =
    {
        readonly provider : string
        readonly model    : string
        generate( request: ImageGenerationRequest ) : Promise<ImageGenerationResponse>
    }

export type SpeechFormat = 'wav' | 'mp3' | 'pcm' | 'ogg';

export type SpeechRequest =
    {
        text       : string
        voice?     : string
        style?     : string
        format?    : SpeechFormat
        speed?     : number
        signal?    : AbortSignal
        timeoutMs? : number
        retry?     : false | { maxRetries? : number }
    }

export type SpeechResponse =
    {
        audio         : Uint8Array
        mimeType      : string
        model         : string
        usage?        : UsageMetrics
        usageMissing? : true
        raw?          : unknown
    }

export type SpeechModel =
    {
        readonly provider : string
        readonly model    : string
        synthesize( request: SpeechRequest ) : Promise<SpeechResponse>
    }
