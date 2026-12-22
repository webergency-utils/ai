import { NO_CAPABILITIES, type LanguageModel } from '../core/protocol.js';
import type
{
    AttachmentType,
    ModelCapabilities,
    ModelRequest,
    ModelResponse,
    ModelStreamChunk
}
    from '../core/types.js';

export type MockModelHandler = ( request: ModelRequest, callIndex: number ) => Promise<ModelResponse> | ModelResponse;

export interface MockLanguageModelOptions
{
    provider?     : string
    model?        : string
    capabilities? : Partial<Omit<ModelCapabilities, 'multimodal'>> & { multimodal? : Partial<Record<AttachmentType, boolean>> }
    responses?    : Array<ModelResponse | Error>
    handler?      : MockModelHandler
    chunkSize?    : number
}

function mergeCapabilities( override?: MockLanguageModelOptions['capabilities'] ): ModelCapabilities
{
    if( !override ){return NO_CAPABILITIES;}

    const multimodal: Record<AttachmentType, boolean> =
        {
            image    : override.multimodal?.image ?? NO_CAPABILITIES.multimodal.image,
            audio    : override.multimodal?.audio ?? NO_CAPABILITIES.multimodal.audio,
            video    : override.multimodal?.video ?? NO_CAPABILITIES.multimodal.video,
            document : override.multimodal?.document ?? NO_CAPABILITIES.multimodal.document
        };

    return {
        structuredOutput    : override.structuredOutput ?? NO_CAPABILITIES.structuredOutput,
        embeddings          : override.embeddings ?? NO_CAPABILITIES.embeddings,
        reasoningContent    : override.reasoningContent ?? NO_CAPABILITIES.reasoningContent,
        promptCacheControl  : override.promptCacheControl ?? NO_CAPABILITIES.promptCacheControl,
        requestCacheControl : override.requestCacheControl ?? NO_CAPABILITIES.requestCacheControl,
        reasoningEffort     : override.reasoningEffort ?? NO_CAPABILITIES.reasoningEffort,
        multimodal
    };
}

function sliceText( text: string, chunkSize?: number ): string[]
{
    if( !text ){return [];}

    if( chunkSize === undefined || chunkSize <= 0 || chunkSize >= text.length )
    {
        return [ text ];
    }

    const step = Math.max( 1, Math.floor( chunkSize ) );
    const out: string[] = [];

    for( let i = 0; i < text.length; i += step )
    {
        out.push( text.slice( i, i + step ) );
    }

    return out;
}

export class MockLanguageModel implements LanguageModel
{
    public readonly provider     : string;
    public readonly model        : string;
    public readonly capabilities : ModelCapabilities;

    #queue   : Array<ModelResponse | Error>;
    #calls   : ModelRequest[] = [];
    #handler : MockModelHandler | undefined;
    #chunkSize? : number;

    constructor( options: MockLanguageModelOptions = {} )
    {
        this.provider = options.provider ?? 'mock';
        this.model = options.model ?? 'mock-model';
        this.capabilities = mergeCapabilities( options.capabilities );
        this.#queue = options.responses ? [ ...options.responses ] : [];
        this.#handler = options.handler;
        this.#chunkSize = options.chunkSize;
    }

    public get calls(): ModelRequest[]
    {
        return [ ...this.#calls ];
    }

    public enqueue( ...items: Array<ModelResponse | Error> ): this
    {
        this.#queue.push( ...items );

        return this;
    }

    public reset(): void
    {
        this.#calls = [];
        this.#queue = [];
    }

    public assertExhausted(): void
    {
        if( this.#queue.length > 0 )
        {
            throw new Error( `MockLanguageModel '${this.provider}:${this.model}' still has ${this.#queue.length} unconsumed response(s) in queue` );
        }
    }

    public async generate( request: ModelRequest ): Promise<ModelResponse>
    {
        const callIndex = this.#calls.length;

        this.#calls.push( request );

        if( this.#queue.length > 0 )
        {
            const next = this.#queue.shift()!;

            if( next instanceof Error )
            {
                throw next;
            }

            return next;
        }

        if( this.#handler )
        {
            return await this.#handler( request, callIndex );
        }

        throw new Error( `MockLanguageModel '${this.provider}:${this.model}' response queue exhausted after ${callIndex} call(s)` );
    }

    public async *stream( request: ModelRequest ): AsyncIterable<ModelStreamChunk>
    {
        const response = await this.generate( request );

        if( response.reasoningContent )
        {
            const slices = sliceText( response.reasoningContent, this.#chunkSize );

            for( const slice of slices )
            {
                yield { deltaContent : '', deltaReasoningContent : slice };
            }
        }

        if( response.content )
        {
            const slices = sliceText( response.content, this.#chunkSize );

            for( const slice of slices )
            {
                yield { deltaContent : slice };
            }
        }

        if( response.toolCalls )
        {
            for( let i = 0; i < response.toolCalls.length; i++ )
            {
                const toolCall = response.toolCalls[ i ]!;

                yield {
                    deltaContent : '',
                    deltaToolCall :
                        {
                            index     : i,
                            id        : toolCall.id,
                            name      : toolCall.name,
                            arguments : JSON.stringify( toolCall.arguments ),
                            ...( toolCall.providerMetadata !== undefined ? { providerMetadata : toolCall.providerMetadata } : {} )
                        }
                };
            }
        }

        const terminal: ModelStreamChunk =
            {
                deltaContent : '',
                finishReason : response.finishReason,
                ...( response.toolCalls !== undefined ? { toolCalls : response.toolCalls } : {} ),
                ...( response.structured !== undefined ? { structured : response.structured } : {} ),
                ...( response.usage !== undefined ? { usage : response.usage } : {} ),
                ...( response.model !== undefined ? { model : response.model } : {} ),
                ...( response.responseId !== undefined ? { responseId : response.responseId } : {} ),
                ...( response.providerMetadata !== undefined ? { providerMetadata : response.providerMetadata } : {} )
            };

        yield terminal;
    }
}

export function createMockModel( options: MockLanguageModelOptions = {} ): MockLanguageModel
{
    return new MockLanguageModel( options );
}
