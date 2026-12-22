import { getCapabilities, type LanguageModel } from '../core/protocol.js';
import type { ModelCapabilities, ModelRequest, ModelResponse, ModelStreamChunk, PromptCacheConfig, PromptCacheMode } from '../core/types.js';
import type { DecisionModel, DecisionQuestions, DecisionRequest, DecisionResponse } from '../core/decision.js';
import type { EmbeddingOptions, EmbeddingProtocol, EmbeddingResponse } from '../core/embeddings.js';
import type { SpendTracker } from '../spend/tracker.js';
import type { Span } from '../trace/types.js';
import type { ExecutionContext } from '../agent/context.js';
import { applyModelCallAttributes, captureContent, GENAI_ATTR } from '../trace/genai.js';
import { toTraceparent } from '../trace/propagation.js';

export interface MeteredModelOptions
{
    tracker   : SpendTracker
    /** Optional override when the adapter's configured base URL is non-default. */
    baseUrl?  : string
    /** Optional active span for post-call spend attachment (R28). GenAI attributes are set on it too. */
    getSpan?  : () => Span | undefined
    /**
     * Standalone telemetry: when no `getSpan` is given, each call runs in its own `model` span under this
     * context, so non-agent users get model/token attributes and spend on a span.
     */
    context?  : ExecutionContext
    threadId? : string
    agentId?  : string
}


interface OpenedSpan
{
    span?  : Span
    /** Ends a span this wrapper opened; no-op for a span supplied through `getSpan`. */
    close( error?: unknown ): Promise<void>
}

/**
 * Resolves the span a call reports to: the caller's `getSpan()` span, else a fresh child span of `context`
 * (opened through `withSpan` so collector `span:end` / `trace:complete` still fire), else none.
 */
async function openCallSpan( 
    name: string, 
    getSpan?: () => Span | undefined, 
    context?: ExecutionContext 
): Promise<OpenedSpan>
{
    if( getSpan )
    {
        return { span : getSpan(), close : async () => {} };
    }

    if( !context )
    {
        return { close : async () => {} };
    }

    let release!: () => void;
    let ready!: ( span: Span ) => void;
    const held = new Promise<void>( ( resolve ) => {release = resolve;} );
    const opened = new Promise<Span>( ( resolve ) => {ready = resolve;} );
    const finished = context.withSpan( 
        name, 
        async ( span ) => 
        {
            ready( span );
            await held;
        }, 
        { kind : 'model' } 
    );

    const span = await opened;

    return {
        span,
        close : async ( error ) => 
        {
            if( error !== undefined )
            {
                span.status = 'error';
                span.errorDetails = 
                    {
                        message : error instanceof Error ? error.message : String( error ),
                        name    : error instanceof Error ? error.name : undefined,
                        stack   : error instanceof Error ? error.stack : undefined
                    };
            }

            release();
            await finished;
        }
    };
}

function extractPromptCacheMode( config?: PromptCacheConfig ): PromptCacheMode | undefined
{
    if( config === undefined ){return undefined;}

    return typeof config === 'string' ? config : config.mode;
}

function resolvePromptCacheMode( request: ModelRequest, inner: LanguageModel ): PromptCacheMode | undefined
{
    const innerConfig = ( inner as { config? : { promptCache? : PromptCacheConfig } } ).config?.promptCache;

    return extractPromptCacheMode( request.promptCache ) ?? extractPromptCacheMode( innerConfig );
}

/**
 * Metering wrapper around LanguageModel (KTD2).
 * Pre-checks model budgets / unpriced caps, records usage or gaps, observes retries.
 */
export class MeteredModel implements LanguageModel
{
    readonly #inner   : LanguageModel;
    readonly #tracker : SpendTracker;
    readonly #baseUrl?: string;
    readonly #getSpan?: () => Span | undefined;
    readonly #context?: ExecutionContext;
    readonly #threadId?: string;
    readonly #agentId?: string;

    constructor( inner: LanguageModel, options: MeteredModelOptions )
    {
        this.#context = options.context;
        this.#inner = inner;
        this.#tracker = options.tracker;
        this.#baseUrl = options.baseUrl;
        this.#getSpan = options.getSpan;
        this.#threadId = options.threadId;
        this.#agentId = options.agentId;
    }

    public get provider(): string
    {
        return this.#inner.provider;
    }

    public get model(): string
    {
        return this.#inner.model;
    }

    public get capabilities(): ModelCapabilities
    {
        return getCapabilities( this.#inner );
    }

    public get inner(): LanguageModel
    {
        return this.#inner;
    }

    public async generate( request: ModelRequest ): Promise<ModelResponse>
    {
        this.#preflight();

        const call = await openCallSpan( 'model:generate', this.#getSpan, this.#context );

        try
        {
            this.#tagRequest( call.span, request );

            const response = await this.#inner.generate( this.#withAttemptObserver( request, call.span ) );

            this.#recordResponse( response, call.span, resolvePromptCacheMode( request, this.#inner ) );
            this.#tagResponse( call.span, request, response.finishReason, response.usage, response.model );
            this.#captureOutput( call.span, response.content, response.toolCalls, response.finishReason );
            await call.close();

            return response;
        }
        catch( error )
        {
            await call.close( error );

            throw error;
        }
    }

    public async* stream( request: ModelRequest ): AsyncIterable<ModelStreamChunk>
    {
        this.#preflight();

        let usage: ModelResponse['usage'];
        let finishReason: string | undefined;
        let servedModel: string | undefined;
        let sawChunk = false;
        let text = '';
        const capturing = !this.#getSpan && this.#context?.capture?.captureContent === true;
        const call = await openCallSpan( 'model:stream', this.#getSpan, this.#context );
        let failure: unknown;

        try
        {
            this.#tagRequest( call.span, request );

            try
            {
                for await ( const chunk of this.#inner.stream( this.#withAttemptObserver( request, call.span ) ) )
                {
                    sawChunk = true;

                    if( chunk.usage )
                    {
                        usage = chunk.usage;
                    }

                    finishReason = chunk.finishReason ?? finishReason;

                    if( chunk.model )
                    {
                        servedModel = chunk.model;
                    }

                    if( capturing )
                    {
                        text += chunk.deltaContent;
                    }

                    yield chunk;
                }
            }
            catch( error )
            {
                failure = error;

                if( sawChunk )
                {
                    this.#tracker.recordSpendGap( 
                        `Stream abandoned after headers for ${this.provider}:${this.model}`, 
                        { provider : this.provider, model : this.model, error }, 
                        { threadId : this.#threadId, agentId : this.#agentId } 
                    );
                }

                throw error;
            }

            this.#tagResponse( call.span, request, finishReason, usage, servedModel );
            this.#captureOutput( call.span, text, undefined, finishReason );

            if( usage )
            {
                this.#recordUsage( usage, call.span, servedModel, resolvePromptCacheMode( request, this.#inner ) );
            }
            else
            {
                this.#tracker.recordSpendGap( 
                    `Stream completed without usage for ${this.provider}:${this.model}`, 
                    { provider : this.provider, model : this.model, usageMissing : true }, 
                    { threadId : this.#threadId, agentId : this.#agentId } 
                );
            }
        }
        finally
        {
            // Also runs when the consumer abandons the stream, so the span never stays open.
            await call.close( failure );
        }
    }

    #captureOutput( span: Span | undefined, content: string, toolCalls: ModelResponse['toolCalls'], finishReason: string | undefined ): void
    {
        if( span && !this.#getSpan )
        {
            captureContent( span, this.#context?.capture, GENAI_ATTR.OUTPUT_MESSAGES, [ { role : 'assistant', content, toolCalls } ], finishReason );
        }
    }

    #tagRequest( span: Span | undefined, request: ModelRequest ): void
    {
        if( span )
        {
            // Only spans this wrapper owns capture content; an `Agent` span captures for itself.
            if( !this.#getSpan )
            {
                captureContent( span, this.#context?.capture, GENAI_ATTR.INPUT_MESSAGES, 
                    request.systemPrompt ? [ { role : 'system', content : request.systemPrompt }, ...request.messages ] : request.messages );
            }

            applyModelCallAttributes( span, 
                {
                    provider : this.provider,
                    model    : this.model,
                    request  : { temperature : request.temperature, maxTokens : request.maxTokens }
                } );
        }
    }

    #tagResponse( 
        span: Span | undefined, 
        request: ModelRequest, 
        finishReason: string | undefined, 
        usage: ModelResponse['usage'], 
        servedModel?: string 
    ): void
    {
        if( span )
        {
            applyModelCallAttributes( span, 
                {
                    provider : this.provider,
                    model    : this.model,
                    request  : { temperature : request.temperature, maxTokens : request.maxTokens },
                    response : { finishReason, usage, model : servedModel }
                } );
        }
    }

    #preflight(): void
    {
        this.#tracker.assertModelCallAllowed( {
            provider : this.provider,
            model    : this.model,
            baseUrl  : this.#baseUrl
        } );
    }

    #withAttemptObserver( request: ModelRequest, span?: Span ): ModelRequest
    {
        const prior = request.onAttempt;
        const traceparent = request.traceparent ?? ( span ? toTraceparent( span ) : undefined );

        return {
            ...request,
            ...( traceparent ? { traceparent } : {} ),
            onAttempt : ( info ) => 
            {
                if( info.attempt > 1 )
                {
                    this.#tracker.recordSpendGap( 
                        `Retry attempt ${info.attempt}/${info.maxAttempts} for ${this.provider}:${this.model}`, 
                        {
                            provider    : this.provider,
                            model       : this.model,
                            attempt     : info.attempt,
                            maxAttempts : info.maxAttempts,
                            delayMs     : info.delayMs,
                            error       : info.error
                        }, 
                        { threadId : this.#threadId, agentId : this.#agentId } 
                    );
                }

                prior?.( info );
            }
        };
    }

    #recordResponse( response: ModelResponse, span?: Span, promptCacheMode?: PromptCacheMode ): void
    {
        if( response.usageMissing || !response.usage )
        {
            this.#tracker.recordSpendGap( 
                response.usageMissing 
                    ? `Vendor SDK returned no usage for ${this.provider}:${this.model}` 
                    : `Response missing usage for ${this.provider}:${this.model}`, 
                { provider : this.provider, model : this.model, usageMissing : true }, 
                { threadId : this.#threadId, agentId : this.#agentId } 
            );

            return;
        }

        this.#recordUsage( response.usage, span, response.model, promptCacheMode );
    }

    #recordUsage( 
        usage: NonNullable<ModelResponse['usage']>, 
        span?: Span, 
        servedModel?: string, 
        promptCacheMode?: PromptCacheMode 
    ): void
    {
        const billedModel = servedModel && servedModel.length > 0 ? servedModel : this.model;

        this.#learnRedirect( billedModel );

        const details = this.#tracker.record( billedModel, usage, {
            provider : this.provider,
            baseUrl  : this.#baseUrl,
            ...( promptCacheMode !== undefined ? { promptCacheMode } : {} )
        } );

        if( span )
        {
            span.recordSpend( {
                category    : 'model',
                subcategory : billedModel,
                costUSD     : details.totalCost,
                units       : usage.totalTokens,
                unitType    : 'tokens'
            } );
        }
    }

    #learnRedirect( servedModel: string ): void
    {
        if( servedModel.toLowerCase() === this.model.toLowerCase() )
        {
            return;
        }

        this.#tracker.calculator.registry.registerRedirect( this.model, servedModel, this.provider );
    }
}

export function createMeteredModel( 
    inner: LanguageModel, 
    options: MeteredModelOptions 
): MeteredModel
{
    return new MeteredModel( inner, options );
}

/**
 * Metering wrapper for embedding models. Same preflight, retry-gap, and usage
 * recording as {@link MeteredModel}; missing usage becomes a spend gap, never zero cost.
 */
export class MeteredEmbeddingModel implements EmbeddingProtocol
{
    readonly #inner   : EmbeddingProtocol;
    readonly #tracker : SpendTracker;
    readonly #baseUrl?: string;
    readonly #getSpan?: () => Span | undefined;
    readonly #context?: ExecutionContext;
    readonly #threadId?: string;
    readonly #agentId?: string;

    constructor( inner: EmbeddingProtocol, options: MeteredModelOptions )
    {
        this.#context = options.context;
        this.#inner = inner;
        this.#tracker = options.tracker;
        this.#baseUrl = options.baseUrl;
        this.#getSpan = options.getSpan;
        this.#threadId = options.threadId;
        this.#agentId = options.agentId;
    }

    public get provider(): string
    {
        return this.#inner.provider;
    }

    public get model(): string
    {
        return this.#inner.model;
    }

    public get inner(): EmbeddingProtocol
    {
        return this.#inner;
    }

    public async embed( input: string | string[], options: EmbeddingOptions = {} ): Promise<EmbeddingResponse>
    {
        this.#tracker.assertModelCallAllowed( {
            provider : this.provider,
            model    : this.model,
            baseUrl  : this.#baseUrl
        } );

        const call = await openCallSpan( 'model:embed', this.#getSpan, this.#context );

        try
        {
            const response = await this.#embed( input, options, call.span );

            await call.close();

            return response;
        }
        catch( error )
        {
            await call.close( error );

            throw error;
        }
    }

    async #embed( input: string | string[], options: EmbeddingOptions, span?: Span ): Promise<EmbeddingResponse>
    {
        if( span )
        {
            applyModelCallAttributes( span, { provider : this.provider, model : this.model, operation : 'embeddings' } );
        }

        const prior = options.onAttempt;
        const traceparent = options.traceparent ?? ( span ? toTraceparent( span ) : undefined );
        const response = await this.#inner.embed( input, {
            ...options,
            ...( traceparent ? { traceparent } : {} ),
            onAttempt : ( info ) => 
            {
                if( info.attempt > 1 )
                {
                    this.#tracker.recordSpendGap( 
                        `Retry attempt ${info.attempt}/${info.maxAttempts} for ${this.provider}:${this.model} embeddings`, 
                        {
                            provider    : this.provider,
                            model       : this.model,
                            attempt     : info.attempt,
                            maxAttempts : info.maxAttempts,
                            delayMs     : info.delayMs,
                            error       : info.error
                        }, 
                        { threadId : this.#threadId, agentId : this.#agentId } 
                    );
                }

                prior?.( info );
            }
        } );

        const servedModel = response.model && response.model.length > 0 ? response.model : undefined;

        if( span )
        {
            applyModelCallAttributes( span, 
                {
                    provider  : this.provider,
                    model     : this.model,
                    operation : 'embeddings',
                    response  : { 
                        usage      : response.usage, 
                        dimensions : response.vectors?.[0]?.length,
                        model      : servedModel
                    }
                } );
        }

        if( !response.usage )
        {
            this.#tracker.recordSpendGap( 
                `Embeddings response missing usage for ${this.provider}:${this.model}`, 
                { provider : this.provider, model : this.model, usageMissing : true }, 
                { threadId : this.#threadId, agentId : this.#agentId } 
            );

            return response;
        }

        const billedModel = servedModel ?? this.model;

        if( billedModel.toLowerCase() !== this.model.toLowerCase() )
        {
            this.#tracker.calculator.registry.registerRedirect( this.model, billedModel, this.provider );
        }

        const details = this.#tracker.record( billedModel, response.usage, {
            provider : this.provider,
            baseUrl  : this.#baseUrl
        } );
        if( span )
        {
            span.recordSpend( {
                category    : 'model',
                subcategory : billedModel,
                costUSD     : details.totalCost,
                units       : response.usage.totalTokens,
                unitType    : 'tokens'
            } );
        }

        return response;
    }
}

export function createMeteredEmbeddingModel( 
    inner: EmbeddingProtocol, 
    options: MeteredModelOptions 
): MeteredEmbeddingModel
{
    return new MeteredEmbeddingModel( inner, options );
}

/**
 * Metering wrapper for decision models. Same preflight, retry-gap, and usage recording as
 * {@link MeteredModel}; missing usage becomes a spend gap, never zero cost.
 * Jev's output tokens are free, so its price table charges input tokens only.
 * Wrap either the language model or the decision adapter built on it, not both.
 */
export class MeteredDecisionModel implements DecisionModel
{
    readonly #inner   : DecisionModel;
    readonly #tracker : SpendTracker;
    readonly #baseUrl?: string;
    readonly #getSpan?: () => Span | undefined;
    readonly #threadId?: string;
    readonly #agentId?: string;

    constructor( inner: DecisionModel, options: MeteredModelOptions )
    {
        this.#inner = inner;
        this.#tracker = options.tracker;
        this.#baseUrl = options.baseUrl;
        this.#getSpan = options.getSpan;
        this.#threadId = options.threadId;
        this.#agentId = options.agentId;
    }

    public get provider(): string
    {
        return this.#inner.provider;
    }

    public get model(): string
    {
        return this.#inner.model;
    }

    public get inner(): DecisionModel
    {
        return this.#inner;
    }

    public async decide<Q extends DecisionQuestions>( request: DecisionRequest<Q> ): Promise<DecisionResponse<Q>>
    {
        this.#tracker.assertModelCallAllowed( {
            provider : this.provider,
            model    : this.model,
            baseUrl  : this.#baseUrl
        } );

        const prior = request.onAttempt;
        const response = await this.#inner.decide( {
            ...request,
            onAttempt : ( info ) => 
            {
                if( info.attempt > 1 )
                {
                    this.#tracker.recordSpendGap( 
                        `Retry attempt ${info.attempt}/${info.maxAttempts} for ${this.provider}:${this.model} decision`, 
                        {
                            provider    : this.provider,
                            model       : this.model,
                            attempt     : info.attempt,
                            maxAttempts : info.maxAttempts,
                            delayMs     : info.delayMs,
                            error       : info.error
                        }, 
                        { threadId : this.#threadId, agentId : this.#agentId } 
                    );
                }

                prior?.( info );
            }
        } );

        if( !response.usage )
        {
            this.#tracker.recordSpendGap( 
                `Decision response missing usage for ${this.provider}:${this.model}`, 
                { provider : this.provider, model : this.model, usageMissing : true }, 
                { threadId : this.#threadId, agentId : this.#agentId } 
            );

            return response;
        }

        const billedModel = response.model && response.model.length > 0 ? response.model : this.model;

        if( billedModel.toLowerCase() !== this.model.toLowerCase() )
        {
            this.#tracker.calculator.registry.registerRedirect( this.model, billedModel, this.provider );
        }

        const details = this.#tracker.record( billedModel, response.usage, {
            provider : this.provider,
            baseUrl  : this.#baseUrl
        } );
        const span = this.#getSpan?.();

        if( span )
        {
            applyModelCallAttributes( span, { 
                provider : this.provider, 
                model    : this.model, 
                response : { usage : response.usage, model : response.model } 
            } );
            span.recordSpend( {
                category    : 'model',
                subcategory : billedModel,
                costUSD     : details.totalCost,
                units       : response.usage.totalTokens,
                unitType    : 'tokens'
            } );
        }

        return response;
    }
}

export function createMeteredDecisionModel( 
    inner: DecisionModel, 
    options: MeteredModelOptions 
): MeteredDecisionModel
{
    return new MeteredDecisionModel( inner, options );
}
