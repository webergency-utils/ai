import type { ModelPricing, PricingRegistry, PricingTier } from './pricing.js';

const PROVIDER_PREFIX_MAP: Readonly<Record<string, string>> =
    {
        google    : 'gemini',
        vertex_ai : 'gemini',
        gemini    : 'gemini',
        mistralai : 'mistral',
        mistral   : 'mistral',
        openai    : 'openai',
        anthropic : 'anthropic',
        deepseek  : 'deepseek',
        groq      : 'groq'
    };

function toCanonicalPricingKey( rawId: string ): string | undefined
{
    const lower = rawId.toLowerCase();
    const slashIndex = lower.indexOf( '/' );

    if( slashIndex <= 0 ){return undefined;}

    const prefix = lower.slice( 0, slashIndex );
    const model = lower.slice( slashIndex + 1 );

    if( !model || !Object.hasOwn( PROVIDER_PREFIX_MAP, prefix ) ){return undefined;}

    return `${PROVIDER_PREFIX_MAP[ prefix ]}:${model}`;
}

function parsePerMillionString( raw?: string ): number | undefined
{
    if( raw === undefined || raw === '' ){return undefined;}

    const value = parseFloat( raw );

    return Number.isFinite( value ) ? value * 1_000_000 : undefined;
}

interface LiteLLMModelSpec
{
    input_cost_per_token?                              : number
    output_cost_per_token?                             : number
    cache_read_input_token_cost?                       : number
    cache_creation_input_token_cost?                   : number
    cache_creation_input_token_cost_above_1hr?         : number
    output_cost_per_reasoning_token?                   : number
    input_cost_per_token_above_200k_tokens?            : number
    output_cost_per_token_above_200k_tokens?           : number
    cache_read_input_token_cost_above_200k_tokens?     : number
    cache_creation_input_token_cost_above_200k_tokens? : number
    input_cost_per_token_above_272k_tokens?            : number
    output_cost_per_token_above_272k_tokens?           : number
    cache_read_input_token_cost_above_272k_tokens?     : number
    cache_creation_input_token_cost_above_272k_tokens? : number
}

function buildLiteLLMUpperTier( 
    spec: LiteLLMModelSpec, 
    suffix: 'above_200k_tokens' | 'above_272k_tokens', 
    base: ModelPricing 
): PricingTier | undefined
{
    const inputRaw = spec[ `input_cost_per_token_${suffix}` ];
    const outputRaw = spec[ `output_cost_per_token_${suffix}` ];
    const cacheReadRaw = spec[ `cache_read_input_token_cost_${suffix}` ];
    const cacheWriteRaw = spec[ `cache_creation_input_token_cost_${suffix}` ];

    if( 
        typeof inputRaw !== 'number' 
        && typeof outputRaw !== 'number' 
        && typeof cacheReadRaw !== 'number' 
        && typeof cacheWriteRaw !== 'number' 
    )
    {
        return undefined;
    }

    const tier: PricingTier =
        {
            upToPromptTokens : null,
            inputPerMillion  : typeof inputRaw === 'number' ? inputRaw * 1_000_000 : base.inputPerMillion,
            outputPerMillion : typeof outputRaw === 'number' ? outputRaw * 1_000_000 : base.outputPerMillion
        };

    if( typeof cacheReadRaw === 'number' )
    {
        tier.cacheReadPerMillion = cacheReadRaw * 1_000_000;
    }

    if( typeof cacheWriteRaw === 'number' )
    {
        tier.cacheWritePerMillion = cacheWriteRaw * 1_000_000;
    }

    return tier;
}

export interface PricingSource
{
    readonly name : string
    fetchPricing(): Promise<Record<string, ModelPricing>>
}

export interface OpenRouterPricingSourceOptions
{
    baseUrl? : string
    apiKey?  : string
}

export class OpenRouterPricingSource implements PricingSource
{
    readonly name = 'openrouter';
    readonly #baseUrl: string;
    readonly #apiKey?: string;

    constructor( options: OpenRouterPricingSourceOptions = {} )
    {
        this.#baseUrl = options.baseUrl ?? 'https://openrouter.ai/api/v1';
        this.#apiKey = options.apiKey;
    }

    public async fetchPricing(): Promise<Record<string, ModelPricing>>
    {
        const headers: Record<string, string> = {
            'Accept' : 'application/json'
        };

        if( this.#apiKey )
        {
            headers[ 'Authorization' ] = `Bearer ${ this.#apiKey }`;
        }

        const response = await fetch( `${ this.#baseUrl }/models`, {
            method : 'GET',
            headers
        } );

        if( !response.ok )
        {
            throw new Error( `Failed to fetch OpenRouter models: ${ response.status } ${ response.statusText }` );
        }

        const body = await response.json() as {
            data?: Array<{
                id       : string
                pricing? : {
                    prompt?             : string
                    completion?         : string
                    request?            : string
                    image?              : string
                    input_cache_read?   : string
                    input_cache_write?  : string
                    internal_reasoning? : string
                }
            }>
        };

        const result: Record<string, ModelPricing> = {};

        if( !Array.isArray( body?.data ) ){return result;}

        for( const item of body.data )
        {
            if( !item.id || !item.pricing ){continue;}

            const promptPerToken = parseFloat( item.pricing.prompt ?? '0' );
            const completionPerToken = parseFloat( item.pricing.completion ?? '0' );

            if( isNaN( promptPerToken ) || isNaN( completionPerToken ) ){continue;}

            const pricing: ModelPricing = 
                {
                    inputPerMillion  : promptPerToken * 1_000_000,
                    outputPerMillion : completionPerToken * 1_000_000
                };

            const cacheReadPerMillion = parsePerMillionString( item.pricing.input_cache_read );
            const cacheWritePerMillion = parsePerMillionString( item.pricing.input_cache_write );
            const reasoningPerMillion = parsePerMillionString( item.pricing.internal_reasoning );

            if( cacheReadPerMillion !== undefined )
            {
                pricing.cacheReadPerMillion = cacheReadPerMillion;
            }

            if( cacheWritePerMillion !== undefined )
            {
                pricing.cacheWritePerMillion = cacheWritePerMillion;
            }

            if( reasoningPerMillion !== undefined )
            {
                pricing.reasoningPerMillion = reasoningPerMillion;
            }

            // Register raw OpenRouter identifier (e.g. "openai/gpt-4o")
            result[ item.id.toLowerCase() ] = pricing;

            // Register canonical provider:model key so synced rates override DEFAULT_PRICING
            const canonicalKey = toCanonicalPricingKey( item.id );

            if( canonicalKey )
            {
                result[ canonicalKey ] = pricing;
            }

            // Also register short identifier if namespaced (e.g. "gpt-4o")
            const slashIndex = item.id.indexOf( '/' );

            if( slashIndex !== -1 )
            {
                const shortId = item.id.slice( slashIndex + 1 ).toLowerCase();

                if( !result[ shortId ] )
                {
                    result[ shortId ] = pricing;
                }
            }
        }

        return result;
    }
}

export interface LiteLLMPricingSourceOptions
{
    url? : string
}

export class LiteLLMPricingSource implements PricingSource
{
    readonly name = 'litellm';
    readonly #url: string;

    constructor( options: LiteLLMPricingSourceOptions = {} )
    {
        this.#url = options.url ?? 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
    }

    public async fetchPricing(): Promise<Record<string, ModelPricing>>
    {
        const response = await fetch( this.#url, {
            method  : 'GET',
            headers : { 'Accept' : 'application/json' }
        } );

        if( !response.ok )
        {
            throw new Error( `Failed to fetch LiteLLM model catalog: ${ response.status } ${ response.statusText }` );
        }

        const data = await response.json() as Record<string, LiteLLMModelSpec>;

        const result: Record<string, ModelPricing> = {};

        for( const [ model, spec ] of Object.entries( data ) )
        {
            if( typeof spec !== 'object' || spec === null ){continue;}
            if( typeof spec.input_cost_per_token !== 'number' || typeof spec.output_cost_per_token !== 'number' ){continue;}

            const pricing: ModelPricing = 
                {
                    inputPerMillion  : spec.input_cost_per_token * 1_000_000,
                    outputPerMillion : spec.output_cost_per_token * 1_000_000
                };

            if( typeof spec.cache_read_input_token_cost === 'number' )
            {
                pricing.cacheReadPerMillion = spec.cache_read_input_token_cost * 1_000_000;
            }

            if( typeof spec.cache_creation_input_token_cost === 'number' )
            {
                pricing.cacheWritePerMillion = spec.cache_creation_input_token_cost * 1_000_000;
            }

            if( typeof spec.cache_creation_input_token_cost_above_1hr === 'number' )
            {
                pricing.cacheWrite1hPerMillion = spec.cache_creation_input_token_cost_above_1hr * 1_000_000;
            }

            if( typeof spec.output_cost_per_reasoning_token === 'number' )
            {
                pricing.reasoningPerMillion = spec.output_cost_per_reasoning_token * 1_000_000;
            }

            const baseTier = ( upTo: number ): PricingTier =>
            {
                const tier: PricingTier =
                    {
                        upToPromptTokens : upTo,
                        inputPerMillion  : pricing.inputPerMillion,
                        outputPerMillion : pricing.outputPerMillion
                    };

                if( pricing.cacheReadPerMillion !== undefined )
                {
                    tier.cacheReadPerMillion = pricing.cacheReadPerMillion;
                }

                if( pricing.cacheWritePerMillion !== undefined )
                {
                    tier.cacheWritePerMillion = pricing.cacheWritePerMillion;
                }

                return tier;
            };

            const above200k = buildLiteLLMUpperTier( spec, 'above_200k_tokens', pricing );
            const above272k = buildLiteLLMUpperTier( spec, 'above_272k_tokens', pricing );

            if( above200k && above272k )
            {
                pricing.tiers = [ baseTier( 200_000 ), { ...above200k, upToPromptTokens : 272_000 }, above272k ];
            }
            else if( above200k )
            {
                pricing.tiers = [ baseTier( 200_000 ), above200k ];
            }
            else if( above272k )
            {
                pricing.tiers = [ baseTier( 272_000 ), above272k ];
            }

            result[ model.toLowerCase() ] = pricing;

            const canonicalKey = toCanonicalPricingKey( model );

            if( canonicalKey )
            {
                result[ canonicalKey ] = pricing;
            }
        }

        return result;
    }
}

export interface CustomHttpPricingSourceOptions
{
    url        : string
    name?      : string
    headers?   : Record<string, string>
    transform? : ( raw: unknown ) => Record<string, ModelPricing>
}

export class CustomHttpPricingSource implements PricingSource
{
    readonly name: string;
    readonly #url: string;
    readonly #headers?: Record<string, string>;
    readonly #transform?: ( raw: unknown ) => Record<string, ModelPricing>;

    constructor( options: CustomHttpPricingSourceOptions )
    {
        this.name = options.name ?? 'custom-http';
        this.#url = options.url;
        this.#headers = options.headers;
        this.#transform = options.transform;
    }

    public async fetchPricing(): Promise<Record<string, ModelPricing>>
    {
        const response = await fetch( this.#url, {
            method  : 'GET',
            headers : this.#headers
        } );

        if( !response.ok )
        {
            throw new Error( `Custom pricing source request failed: ${ response.status } ${ response.statusText }` );
        }

        const json = await response.json();

        if( this.#transform )
        {
            return this.#transform( json );
        }

        return json as Record<string, ModelPricing>;
    }
}

export interface PricingSyncOptions
{
    registry    : PricingRegistry
    source      : PricingSource
    intervalMs? : number
    autoStart?  : boolean
    onError?    : ( error: unknown ) => void
}

export class PricingSyncService
{
    readonly #registry: PricingRegistry;
    readonly #source: PricingSource;
    readonly #onError?: ( error: unknown ) => void;
    #intervalMs?: number;
    #timer?: NodeJS.Timeout;

    constructor( options: PricingSyncOptions )
    {
        this.#registry = options.registry;
        this.#source = options.source;
        this.#intervalMs = options.intervalMs;
        this.#onError = options.onError;

        if( options.autoStart && this.#intervalMs && this.#intervalMs > 0 )
        {
            this.startAutoSync( this.#intervalMs );
        }
    }

    public async sync(): Promise<void>
    {
        try
        {
            const pricing = await this.#source.fetchPricing();

            this.#registry.updateMany( pricing );
        }
        catch( error: unknown )
        {
            if( this.#onError )
            {
                this.#onError( error );
            }
            else
            {
                throw error;
            }
        }
    }

    public startAutoSync( intervalMs?: number ): void
    {
        this.stopAutoSync();

        const ms = intervalMs ?? this.#intervalMs;

        if( !ms || ms <= 0 )
        {
            throw new Error( 'A positive intervalMs is required to start auto-sync' );
        }

        this.#intervalMs = ms;

        this.#timer = setInterval( () =>
        {
            this.sync().catch( ( err ) =>
            {
                if( this.#onError ){this.#onError( err );}
            } );
        }, ms );

        if( typeof this.#timer?.unref === 'function' )
        {
            this.#timer.unref();
        }
    }

    public stopAutoSync(): void
    {
        if( this.#timer )
        {
            clearInterval( this.#timer );
            this.#timer = undefined;
        }
    }
}
