import { getCapabilities, type LanguageModel } from '../core/protocol.js';
import { question, type DecisionModel } from '../core/decision.js';
import {
    CancelledError,
    CapabilityError,
    InvalidInputError,
    ProviderError,
    QuotaExceededError,
    RateLimitError,
    TimeoutError
} from '../core/error.js';
import type { ModelCapabilities, ModelRequest, ModelResponse, ModelStreamChunk } from '../core/types.js';
import { WarningEmitter, type WarningListener } from '../core/warning.js';
import { CircuitBreaker, type CircuitBreakerOptions } from './circuit-breaker.js';

export interface RouterTarget
{
    id?     : string
    model   : LanguageModel
    weight? : number
    tags?   : string[]
}

export interface DecisionRouterConfig
{
    model         : DecisionModel
    routes        : Record<string, string>
    instructions? : string
}

export interface RouterModelOptions
{
    targets         : RouterTarget[]
    circuitBreaker? : CircuitBreakerOptions | false
    stickyKey?      : ( request: ModelRequest ) => string | undefined
    stickyTtlMs?    : number
    decisionRouter? : DecisionRouterConfig
    onWarning?      : WarningListener
    now?            : () => number
    provider?       : string
    model?          : string
}

interface ResolvedTarget
{
    id       : string
    model    : LanguageModel
    weight?  : number
    tags?    : string[]
    breaker? : CircuitBreaker
}

interface StickyEntry
{
    targetId  : string
    expiresAt : number
}

const DEFAULT_STICKY_TTL_MS = 300_000;

function defaultStickyKey( request: ModelRequest ): string | undefined
{
    if( request.promptCacheKey )
    {
        return request.promptCacheKey;
    }

    if( request.promptCache && typeof request.promptCache === 'object' )
    {
        return request.promptCache.key;
    }

    return undefined;
}

function mergeCapabilities( targets: readonly RouterTarget[] ): ModelCapabilities
{
    const caps = targets.map( ( target ) => {return getCapabilities( target.model );} );

    return {
        structuredOutput    : caps.every( ( c ) => {return c.structuredOutput;} ),
        embeddings          : caps.every( ( c ) => {return c.embeddings;} ),
        reasoningContent    : caps.every( ( c ) => {return c.reasoningContent;} ),
        promptCacheControl  : caps.every( ( c ) => {return c.promptCacheControl;} ),
        requestCacheControl : caps.every( ( c ) => {return Boolean( c.requestCacheControl );} ),
        reasoningEffort     : caps.every( ( c ) => {return Boolean( c.reasoningEffort );} ),
        multimodal :
            {
                image    : caps.every( ( c ) => {return c.multimodal.image;} ),
                audio    : caps.every( ( c ) => {return c.multimodal.audio;} ),
                video    : caps.every( ( c ) => {return c.multimodal.video;} ),
                document : caps.every( ( c ) => {return c.multimodal.document;} )
            }
    };
}

function isFailoverError( error: unknown ): boolean
{
    if( error instanceof CancelledError || error instanceof InvalidInputError || error instanceof CapabilityError )
    {
        return false;
    }

    if( error instanceof RateLimitError || error instanceof QuotaExceededError || error instanceof TimeoutError )
    {
        return true;
    }

    if( error instanceof ProviderError )
    {
        const status = error.statusCode;

        return status === 408 || status === 409 || status === 429 || status === 498 || status >= 500;
    }

    return false;
}

function extractDecisionInput( request: ModelRequest ): string
{
    const parts: string[] = [];

    if( request.systemPrompt )
    {
        parts.push( `system: ${request.systemPrompt}` );
    }

    for( const message of request.messages )
    {
        parts.push( `${message.role}: ${message.content}` );
    }

    return parts.join( '\n' );
}

function errorSummary( error: unknown ): string
{
    return error instanceof Error ? `${error.name}: ${error.message}` : String( error );
}

export class RouterModel implements LanguageModel
{
    public readonly provider     : string;
    public readonly model        : string;
    public readonly capabilities : ModelCapabilities;

    readonly #targets         : ResolvedTarget[];
    readonly #targetsById     = new Map<string, ResolvedTarget>();
    readonly #stickyKey       : ( request: ModelRequest ) => string | undefined;
    readonly #stickyTtlMs     : number;
    readonly #sticky          = new Map<string, StickyEntry>();
    readonly #decisionRouter? : DecisionRouterConfig;
    readonly #warnings        = new WarningEmitter();
    readonly #now             : () => number;

    constructor( options: RouterModelOptions )
    {
        if( !options.targets || options.targets.length === 0 )
        {
            throw new InvalidInputError( 'RouterModel requires at least one target' );
        }

        this.#now = options.now ?? Date.now;
        this.#stickyKey = options.stickyKey ?? defaultStickyKey;
        this.#stickyTtlMs = Math.max( 0, options.stickyTtlMs ?? DEFAULT_STICKY_TTL_MS );
        this.#decisionRouter = options.decisionRouter;

        if( options.onWarning )
        {
            this.#warnings.on( options.onWarning );
        }

        const breakerOptions = options.circuitBreaker === false
            ? undefined
            : { ...( options.circuitBreaker ?? {} ), now : options.circuitBreaker?.now ?? this.#now };

        this.#targets = options.targets.map( ( target, index ) =>
        {
            const baseId = target.id ?? `${target.model.provider}:${target.model.model}`;
            const id = this.#targetsById.has( baseId ) ? `${baseId}#${index}` : baseId;
            const resolved: ResolvedTarget =
                {
                    id,
                    model   : target.model,
                    weight  : target.weight,
                    tags    : target.tags,
                    breaker : breakerOptions ? new CircuitBreaker( breakerOptions ) : undefined
                };

            this.#targetsById.set( id, resolved );

            return resolved;
        } );

        this.provider = options.provider ?? 'router';
        this.model = options.model ?? this.#targets[0].model.model;
        this.capabilities = mergeCapabilities( options.targets );
    }

    public onWarning( listener: WarningListener ): () => void
    {
        return this.#warnings.on( listener );
    }

    public get targetIds(): string[]
    {
        return this.#targets.map( ( target ) => {return target.id;} );
    }

    public getCircuitState( targetId: string ): string | undefined
    {
        return this.#targetsById.get( targetId )?.breaker?.state;
    }

    public async generate( request: ModelRequest ): Promise<ModelResponse>
    {
        const candidates = await this.#resolveCandidates( request );
        const stickyKey = this.#stickyKey( request );
        let lastError: unknown;

        for( let i = 0; i < candidates.length; i++ )
        {
            const target = candidates[i];

            try
            {
                const response = await target.model.generate( request );

                target.breaker?.recordSuccess();
                this.#recordSticky( stickyKey, target.id );

                return response;
            }
            catch( error )
            {
                if( !isFailoverError( error ) )
                {
                    throw error;
                }

                target.breaker?.recordFailure();
                lastError = error;

                if( i + 1 < candidates.length )
                {
                    this.#warnings.emit( {
                        code    : 'router_failover',
                        message : `Target '${target.id}' failed (${errorSummary( error )}); falling back to '${candidates[i + 1].id}'`,
                        details : { from : target.id, to : candidates[i + 1].id, error }
                    } );
                }
            }
        }

        throw lastError;
    }

    public async* stream( request: ModelRequest ): AsyncIterable<ModelStreamChunk>
    {
        const candidates = await this.#resolveCandidates( request );
        const stickyKey = this.#stickyKey( request );
        let lastError: unknown;

        for( let i = 0; i < candidates.length; i++ )
        {
            const target = candidates[i];
            let yieldedAny = false;

            try
            {
                for await ( const chunk of target.model.stream( request ) )
                {
                    yieldedAny = true;
                    yield chunk;
                }

                target.breaker?.recordSuccess();
                this.#recordSticky( stickyKey, target.id );

                return;
            }
            catch( error )
            {
                if( yieldedAny || !isFailoverError( error ) )
                {
                    throw error;
                }

                target.breaker?.recordFailure();
                lastError = error;

                if( i + 1 < candidates.length )
                {
                    this.#warnings.emit( {
                        code    : 'router_failover',
                        message : `Target '${target.id}' failed before streaming (${errorSummary( error )}); falling back to '${candidates[i + 1].id}'`,
                        details : { from : target.id, to : candidates[i + 1].id, error }
                    } );
                }
            }
        }

        throw lastError;
    }

    async #resolveCandidates( request: ModelRequest ): Promise<ResolvedTarget[]>
    {
        const decisionTargetId = await this.#resolveDecisionTargetId( request );
        const stickyTargetId = this.#resolveStickyTargetId( request );
        const ordered: ResolvedTarget[] = [];
        const added = new Set<string>();

        const pushIfPresent = ( id: string | undefined ): void =>
        {
            if( !id || added.has( id ) ){return;}

            const target = this.#targetsById.get( id );

            if( target )
            {
                ordered.push( target );
                added.add( id );
            }
        };

        pushIfPresent( decisionTargetId );
        pushIfPresent( stickyTargetId );

        for( const target of this.#targets )
        {
            if( !added.has( target.id ) )
            {
                ordered.push( target );
                added.add( target.id );
            }
        }

        const healthy = ordered.filter( ( target ) => {return target.breaker ? target.breaker.canAttempt() : true;} );

        if( healthy.length === 0 )
        {
            const openTargets = ordered.map( ( target ) => {return target.id;} );

            throw new ProviderError(
                this.provider,
                `All router targets have open circuit breakers: ${openTargets.join( ', ' )}`,
                503,
                { openTargets }
            );
        }

        return healthy;
    }

    async #resolveDecisionTargetId( request: ModelRequest ): Promise<string | undefined>
    {
        const router = this.#decisionRouter;

        if( !router ){return undefined;}

        const labels = Object.keys( router.routes );

        if( labels.length === 0 ){return undefined;}

        try
        {
            const response = await router.model.decide( {
                input : extractDecisionInput( request ),
                questions :
                    {
                        route : question.choice(
                            labels,
                            router.instructions ? { instructions : router.instructions } : {}
                        )
                    },
                signal : request.signal
            } );

            const chosen = response.answers.route?.value;

            return chosen !== undefined ? router.routes[chosen] : undefined;
        }
        catch( error )
        {
            if( error instanceof CancelledError )
            {
                throw error;
            }

            this.#warnings.emit( {
                code    : 'router_decision_failed',
                message : `Decision router failed (${errorSummary( error )}); falling back to default target order`,
                details : { error }
            } );

            return undefined;
        }
    }

    #resolveStickyTargetId( request: ModelRequest ): string | undefined
    {
        const key = this.#stickyKey( request );

        if( !key ){return undefined;}

        const entry = this.#sticky.get( key );

        if( !entry ){return undefined;}

        if( entry.expiresAt <= this.#now() )
        {
            this.#sticky.delete( key );

            return undefined;
        }

        return entry.targetId;
    }

    #recordSticky( key: string | undefined, targetId: string ): void
    {
        if( !key || this.#stickyTtlMs <= 0 ){return;}

        this.#sticky.set( key, {
            targetId,
            expiresAt : this.#now() + this.#stickyTtlMs
        } );
    }
}

export function createRoutedModel( options: RouterModelOptions ): RouterModel
{
    return new RouterModel( options );
}

export function createFallbackModel(
    models: LanguageModel[],
    options: Omit<RouterModelOptions, 'targets'> = {}
): RouterModel
{
    return new RouterModel( {
        ...options,
        targets : models.map( ( m ) => {return { model : m };} )
    } );
}
