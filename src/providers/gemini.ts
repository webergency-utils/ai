import { BaseProviderAdapter } from './base.js';
import type { 
    ModelCapabilities,
    ModelConfig, 
    ModelRequest, 
    ModelResponse, 
    ModelStreamChunk,
    ToolCall,
    UsageMetrics
} from '../core/types.js';
import { toJsonSchema } from '../core/schema.js';
import { resolveOutputMode, toGeminiSchema } from '../core/structured-output.js';
import { ProviderError } from '../core/error.js';
import { toGeminiParts } from '../core/multimodal.js';
import { parseToolArguments } from '../core/tool-stream.js';
import { parseSSEStream, createStreamChunk } from '../core/stream.js';

interface RawGeminiPart
{
    text?             : string
    thought?          : boolean
    thoughtSignature? : string
    inlineData?       : {
        mimeType : string
        data     : string
    }
    fileData? : {
        mimeType : string
        fileUri  : string
    }
    functionCall? : {
        name : string
        args : Record<string, unknown>
    }
    functionResponse? : {
        name     : string
        response : Record<string, unknown>
    }
}

interface RawGeminiCandidate
{
    content?: {
        role?: string
        parts?: RawGeminiPart[]
    }
    finishReason?: string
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

function isPlainObject( value: unknown ): value is Record<string, unknown>
{
    return value !== null && typeof value === 'object' && !Array.isArray( value );
}

function copyThoughtPart( raw: Record<string, unknown> ): RawGeminiPart
{
    const part: RawGeminiPart = {};

    if( typeof raw.thought === 'boolean' )
    {
        part.thought = raw.thought;
    }

    if( typeof raw.text === 'string' )
    {
        part.text = raw.text;
    }

    if( typeof raw.thoughtSignature === 'string' )
    {
        part.thoughtSignature = raw.thoughtSignature;
    }

    return part;
}

interface RawGeminiResponse
{
    candidates?: RawGeminiCandidate[]
    usageMetadata?: RawGeminiUsage
    modelVersion?: string
    [key: string]: unknown
}

export class GeminiProviderAdapter extends BaseProviderAdapter
{
    readonly #baseUrl: string;

    constructor( config: ModelConfig )
    {
        super( config );
        this.#baseUrl = config.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
    }

    protected override get defaultCapabilities(): ModelCapabilities
    {
        return {
            structuredOutput    : true,
            embeddings          : true,
            reasoningContent    : true,
            promptCacheControl  : false,
            requestCacheControl : true,
            reasoningEffort     : true,
            multimodal          : { image : true, audio : true, video : true, document : true }
        };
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

        const apiKey = this.getApiKey( 'GEMINI_API_KEY' );
        const payload = this.buildPayload( request );
        const transport = this.resolveTransportOptions( request );
        const url = `${this.#baseUrl}/models/${this.model}:generateContent`;

        const response = await this.request( {
            url,
            init : {
                method  : 'POST',
                headers : {
                    'Content-Type'   : 'application/json',
                    'x-goog-api-key' : apiKey
                },
                body : JSON.stringify( payload )
            },
            ...transport
        } );

        const data = await response.json() as RawGeminiResponse;
        const candidate = data.candidates?.[0];
        let content = '';
        let reasoningContent = '';
        const toolCalls: ToolCall[] = [];
        const thoughtParts: RawGeminiPart[] = [];

        if( candidate?.content?.parts )
        {
            let callIndex = 0;

            for( const part of candidate.content.parts )
            {
                if( part.thought === true )
                {
                    if( part.text )
                    {
                        reasoningContent += part.text;
                    }
                }
                else if( part.text )
                {
                    content += part.text;
                }

                if( part.functionCall )
                {
                    const call: ToolCall = {
                        id        : `gemini_call_${Date.now()}_${callIndex++}`,
                        name      : part.functionCall.name,
                        arguments : parseToolArguments( this.provider, part.functionCall.name, part.functionCall.args )
                    };

                    if( part.thoughtSignature )
                    {
                        call.providerMetadata = { gemini : { thoughtSignature : part.thoughtSignature } };
                    }

                    toolCalls.push( call );
                }
                else if( part.thoughtSignature )
                {
                    thoughtParts.push( copyThoughtPart( part as unknown as Record<string, unknown> ) );
                }
            }
        }

        let finishReason = this.mapFinishReason( candidate?.finishReason );

        if( toolCalls.length > 0 && finishReason === 'stop' )
        {
            finishReason = 'tool_calls';
        }

        const usage = this.parseUsage( data.usageMetadata );

        return this.withStructured( request, {
            content,
            role      : 'assistant',
            toolCalls : toolCalls.length > 0 ? toolCalls : undefined,
            ...( reasoningContent.length > 0 ? { reasoningContent } : {} ),
            usage,
            model     : typeof data.modelVersion === 'string' ? data.modelVersion : undefined,
            ...( thoughtParts.length > 0 ? { providerMetadata : { gemini : { thoughtParts } } } : {} ),
            finishReason,
            raw       : data
        } );
    }

    public stream( request: ModelRequest ): AsyncIterable<ModelStreamChunk>
    {
        return this.finalizeChunks( request, this.streamChunks( request ) );
    }

    protected async* streamChunks( request: ModelRequest ): AsyncIterable<ModelStreamChunk>
    {
        this.assertRequestSupported( request );

        const apiKey = this.getApiKey( 'GEMINI_API_KEY' );
        const payload = this.buildPayload( request );
        const transport = this.resolveTransportOptions( request );
        const url = `${this.#baseUrl}/models/${this.model}:streamGenerateContent?alt=sse`;

        const response = await this.request( {
            url,
            init : {
                method  : 'POST',
                headers : {
                    'Content-Type'   : 'application/json',
                    'x-goog-api-key' : apiKey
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

        let toolCallIndex = 0;
        let sawTerminal = false;
        const collectedThoughtParts: RawGeminiPart[] = [];

        for await ( const event of parseSSEStream( response.body ) )
        {
            if( !event.data )
            {
                continue;
            }

            let chunkData: RawGeminiResponse;

            try
            {
                chunkData = JSON.parse( event.data ) as RawGeminiResponse;
            }
            catch
            {
                continue;
            }

            const candidate = chunkData.candidates?.[0];
            const finishReason = candidate?.finishReason 
                ? this.mapFinishReason( candidate.finishReason ) 
                : undefined;

            if( finishReason )
            {
                sawTerminal = true;
            }

            const usage = chunkData.usageMetadata ? this.parseUsage( chunkData.usageMetadata ) : undefined;
            const model = typeof chunkData.modelVersion === 'string' ? chunkData.modelVersion : undefined;

            let deltaContent = '';
            let deltaReasoningContent = '';
            const functionCalls: Array<{ name : string, args : Record<string, unknown>, thoughtSignature? : string }> = [];

            if( candidate?.content?.parts )
            {
                for( const part of candidate.content.parts )
                {
                    if( part.thought === true )
                    {
                        if( part.text )
                        {
                            deltaReasoningContent += part.text;
                        }
                    }
                    else if( part.text )
                    {
                        deltaContent += part.text;
                    }

                    if( part.functionCall )
                    {
                        functionCalls.push( {
                            name : part.functionCall.name,
                            args : part.functionCall.args ?? {},
                            ...( part.thoughtSignature ? { thoughtSignature : part.thoughtSignature } : {} )
                        } );
                    }
                    else if( part.thoughtSignature )
                    {
                        collectedThoughtParts.push( copyThoughtPart( part as unknown as Record<string, unknown> ) );
                    }
                }
            }

            const terminalMetadata = finishReason && collectedThoughtParts.length > 0
                ? { gemini : { thoughtParts : [ ...collectedThoughtParts ] } }
                : undefined;

            if( functionCalls.length > 0 )
            {
                for( let i = 0; i < functionCalls.length; i++ )
                {
                    const fc = functionCalls[i];
                    const isFirst = i === 0;
                    const isLast = i === functionCalls.length - 1;

                    yield createStreamChunk( isFirst ? deltaContent : '', {
                        ...( isFirst && deltaReasoningContent ? { deltaReasoningContent } : {} ),
                        deltaToolCall : {
                            index     : toolCallIndex,
                            id        : `gemini_call_${Date.now()}_${toolCallIndex++}`,
                            name      : fc.name,
                            arguments : JSON.stringify( fc.args ),
                            ...( fc.thoughtSignature ? { providerMetadata : { gemini : { thoughtSignature : fc.thoughtSignature } } } : {} )
                        },
                        ...( isLast && terminalMetadata ? { providerMetadata : terminalMetadata } : {} ),
                        finishReason,
                        usage,
                        model,
                        raw : chunkData
                    } );
                }
            }
            else
            {
                yield createStreamChunk( deltaContent, {
                    ...( deltaReasoningContent ? { deltaReasoningContent } : {} ),
                    ...( terminalMetadata ? { providerMetadata : terminalMetadata } : {} ),
                    finishReason,
                    usage,
                    model,
                    raw : chunkData
                } );
            }
        }

        if( !sawTerminal )
        {
            throw new ProviderError( 
                this.provider, 
                'Stream ended without a finishReason terminator', 
                response.status 
            );
        }
    }

    protected buildPayload( request: ModelRequest ): Record<string, unknown>
    {
        const { systemParts, contents } = this.formatContents( request );

        const payload: Record<string, unknown> = { contents };

        if( systemParts.length > 0 )
        {
            payload.systemInstruction = { parts : systemParts };
        }

        const generationConfig: Record<string, unknown> = {};
        const temperature = request.temperature ?? this.config.temperature;

        if( temperature !== undefined )
        {
            generationConfig.temperature = temperature;
        }

        const maxTokens = request.maxTokens ?? this.config.maxTokens;

        if( maxTokens !== undefined )
        {
            generationConfig.maxOutputTokens = maxTokens;
        }

        if( this.config.topP !== undefined )
        {
            generationConfig.topP = this.config.topP;
        }

        const promptCache = this.resolvePromptCache( request );

        if( promptCache?.mode === 'off' )
        {
            payload.cache_control = { mode : 'off' };
        }

        const effort = this.resolveReasoningEffort( request );

        if( effort !== undefined )
        {
            generationConfig.thinkingConfig = effort === 'off'
                ? { thinkingBudget : 0 }
                : { thinkingLevel : effort.toUpperCase() };
        }

        const store = this.resolveStore( request );

        if( store !== undefined )
        {
            payload.store = store;
        }

        const outputMode = resolveOutputMode( request );

        if( outputMode )
        {
            generationConfig.responseMimeType = 'application/json';

            if( outputMode === 'json_schema' )
            {
                generationConfig.responseSchema = toGeminiSchema( toJsonSchema( request.outputSchema ) );
            }
        }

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
                                parameters  : toJsonSchema( tool.parameters )
                            };
                        } )
                    }
                ];

            if( request.toolChoice )
            {
                if( request.toolChoice === 'auto' )
                {
                    payload.toolConfig = { functionCallingConfig : { mode : 'AUTO' } };
                }
                else if( request.toolChoice === 'required' )
                {
                    payload.toolConfig = { functionCallingConfig : { mode : 'ANY' } };
                }
                else if( request.toolChoice === 'none' )
                {
                    payload.toolConfig = { functionCallingConfig : { mode : 'NONE' } };
                }
                else if( typeof request.toolChoice === 'object' && 'name' in request.toolChoice )
                {
                    payload.toolConfig =
                        {
                            functionCallingConfig :
                                {
                                    mode                 : 'ANY',
                                    allowedFunctionNames : [ request.toolChoice.name ]
                                }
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

    protected formatContents( request: ModelRequest ): {
        systemParts : Array<{ text: string }>
        contents    : Array<Record<string, unknown>>
    }
    {
        const systemParts: Array<{ text: string }> = [];
        const contents: Array<Record<string, unknown>> = [];
        const toolNamesById = new Map<string, string>();

        const configSystem = request.systemPrompt ?? this.config.systemPrompt;

        if( configSystem )
        {
            systemParts.push( { text : configSystem } );
        }

        for( const msg of request.messages )
        {
            if( msg.role === 'system' )
            {
                if( msg.content )
                {
                    systemParts.push( { text : msg.content } );
                }

                continue;
            }

            if( msg.role === 'assistant' && msg.toolCalls )
            {
                for( const tc of msg.toolCalls )
                {
                    toolNamesById.set( tc.id, tc.name );
                }
            }

            const role = msg.role === 'assistant' ? 'model' : 'user';
            const parts: RawGeminiPart[] = [];

            if( msg.role === 'tool' )
            {
                const name = msg.name
                    ?? ( msg.toolCallId ? toolNamesById.get( msg.toolCallId ) : undefined )
                    ?? msg.toolCallId
                    ?? 'unknown';

                parts.push( {
                    functionResponse : {
                        name,
                        response : { result : msg.content }
                    }
                } );

                if( msg.attachments && msg.attachments.length > 0 )
                {
                    parts.push( ...toGeminiParts( this.provider, msg.attachments ) as RawGeminiPart[] );
                }

                contents.push( { role : 'user', parts } );
                continue;
            }

            if( msg.role === 'assistant' )
            {
                const geminiMeta = msg.providerMetadata?.gemini;

                if( isPlainObject( geminiMeta ) && Array.isArray( geminiMeta.thoughtParts ) )
                {
                    for( const rawPart of geminiMeta.thoughtParts )
                    {
                        if( isPlainObject( rawPart ) )
                        {
                            const copied = copyThoughtPart( rawPart );

                            if( Object.keys( copied ).length > 0 )
                            {
                                parts.push( copied );
                            }
                        }
                    }
                }
            }

            if( msg.content )
            {
                parts.push( { text : msg.content } );
            }

            if( msg.attachments && msg.attachments.length > 0 )
            {
                parts.push( ...toGeminiParts( this.provider, msg.attachments ) as RawGeminiPart[] );
            }

            if( msg.toolCalls && msg.toolCalls.length > 0 )
            {
                for( const tc of msg.toolCalls )
                {
                    const tcGemini = tc.providerMetadata?.gemini;
                    const thoughtSignature = isPlainObject( tcGemini ) && typeof tcGemini.thoughtSignature === 'string'
                        ? tcGemini.thoughtSignature
                        : undefined;

                    parts.push( {
                        functionCall : {
                            name : tc.name,
                            args : tc.arguments
                        },
                        ...( thoughtSignature !== undefined ? { thoughtSignature } : {} )
                    } );
                }
            }

            contents.push( { role, parts } );
        }

        return { systemParts, contents };
    }

    protected parseUsage( rawUsage?: RawGeminiUsage ): UsageMetrics | undefined
    {
        if( !rawUsage )
        {
            return undefined;
        }

        const promptTokens = rawUsage.promptTokenCount ?? 0;
        const completionTokens = rawUsage.candidatesTokenCount ?? 0;
        const totalTokens = rawUsage.totalTokenCount ?? ( promptTokens + completionTokens );
        const thoughts = Number( rawUsage.thoughtsTokenCount ?? 0 );
        const cacheWriteRaw = rawUsage.cacheCreationTokenCount ?? rawUsage.cachedContentWriteTokenCount;
        const toolUseRaw = rawUsage.toolUsePromptTokenCount;

        return {
            promptTokens,
            completionTokens,
            totalTokens,
            reasoningTokens                   : Number.isFinite( thoughts ) && thoughts > 0 ? thoughts : undefined,
            cachedPromptReadTokens            : rawUsage.cachedContentTokenCount,
            ...( typeof cacheWriteRaw === 'number' && Number.isFinite( cacheWriteRaw ) ? { cachedPromptWriteTokens : cacheWriteRaw } : {} ),
            ...( typeof rawUsage.serviceTier === 'string' && rawUsage.serviceTier.length > 0 ? { serviceTier : rawUsage.serviceTier } : {} ),
            ...( typeof toolUseRaw === 'number' && Number.isFinite( toolUseRaw ) ? { toolUsePromptTokens : toolUseRaw } : {} ),
            promptTokensInclusiveOfCacheRead  : true,
            promptTokensInclusiveOfCacheWrite : true,
            raw                               : rawUsage
        };
    }

    protected mapFinishReason( reason?: string ): ModelResponse['finishReason']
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
}
