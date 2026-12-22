import { ProviderError } from '../core/error.js';
import { stableStringify } from '../core/stable-json.js';
import type { ModelConfig } from '../core/types.js';
import { OpenAIBatchAdapter } from './openai-batch.js';
import { AnthropicBatchAdapter } from './anthropic-batch.js';
import { GeminiBatchAdapter } from './gemini-batch.js';
import { createMeteredBatchModel } from './metered-batch.js';
import type { BatchProtocol } from './types.js';

export type BatchProviderFactory = ( config: ModelConfig ) => BatchProtocol;

function configCacheKey( config: ModelConfig ): string
{
    return stableStringify( config );
}

export class BatchRegistry
{
    readonly #factories = new Map<string, BatchProviderFactory>();
    readonly #cache     = new Map<string, BatchProtocol>();

    constructor()
    {
        this.register( 'openai', ( config ) => {return new OpenAIBatchAdapter( config );} );
        this.register( 'anthropic', ( config ) => {return new AnthropicBatchAdapter( config );} );
        this.register( 'gemini', ( config ) => {return new GeminiBatchAdapter( config );} );
    }

    public register( providerId: string, factory: BatchProviderFactory ): void
    {
        this.#factories.set( providerId.toLowerCase(), factory );
    }

    public has( providerId: string ): boolean
    {
        return this.#factories.has( providerId.toLowerCase() );
    }

    public create( config: ModelConfig ): BatchProtocol
    {
        const providerId = config.provider.toLowerCase();
        const factory = this.#factories.get( providerId );

        if( !factory )
        {
            throw new ProviderError(
                config.provider,
                `Provider '${config.provider}' is not registered in BatchRegistry`
            );
        }

        const cacheKey = configCacheKey( config );
        const cached = this.#cache.get( cacheKey );

        if( cached ){return cached;}

        const adapter = factory( config );
        this.#cache.set( cacheKey, adapter );

        return adapter;
    }

    public clearCache(): void
    {
        this.#cache.clear();
    }
}

export const defaultBatchRegistry = new BatchRegistry();

export function createBatchModel( config: ModelConfig ): BatchProtocol
{
    return defaultBatchRegistry.create( config );
}

export { createMeteredBatchModel };
