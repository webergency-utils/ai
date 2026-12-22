import type { SpendTracker } from '../spend/tracker.js';
import type {
    BatchCallOptions,
    BatchJob,
    BatchProtocol,
    BatchRequestItem,
    BatchResultItem,
    BatchSubmitOptions,
    BatchWaitOptions
} from './types.js';

export interface MeteredBatchOptions
{
    tracker   : SpendTracker
    baseUrl?  : string
    threadId? : string
    agentId?  : string
}

export class MeteredBatchModel implements BatchProtocol
{
    readonly #inner    : BatchProtocol;
    readonly #tracker  : SpendTracker;
    readonly #baseUrl? : string;
    readonly #threadId?: string;
    readonly #agentId? : string;

    constructor( inner: BatchProtocol, options: MeteredBatchOptions )
    {
        this.#inner = inner;
        this.#tracker = options.tracker;
        this.#baseUrl = options.baseUrl;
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

    public get inner(): BatchProtocol
    {
        return this.#inner;
    }

    public async submit( items: BatchRequestItem[], options?: BatchSubmitOptions ): Promise<BatchJob>
    {
        this.#tracker.assertModelCallAllowed( {
            provider : this.provider,
            model    : this.model,
            baseUrl  : this.#baseUrl
        } );

        return this.#inner.submit( items, options );
    }

    public status( jobId: string, options?: BatchCallOptions ): Promise<BatchJob>
    {
        return this.#inner.status( jobId, options );
    }

    public cancel( jobId: string, options?: BatchCallOptions ): Promise<BatchJob>
    {
        return this.#inner.cancel( jobId, options );
    }

    public wait( jobId: string, options?: BatchWaitOptions ): Promise<BatchJob>
    {
        return this.#inner.wait( jobId, options );
    }

    public async* results( jobOrId: string | BatchJob, options?: BatchCallOptions ): AsyncIterable<BatchResultItem>
    {
        for await ( const item of this.#inner.results( jobOrId, options ) )
        {
            if( item.response )
            {
                if( item.response.usage && !item.response.usageMissing )
                {
                    const billedModel = item.response.model && item.response.model.length > 0
                        ? item.response.model
                        : this.model;

                    if( billedModel.toLowerCase() !== this.model.toLowerCase() )
                    {
                        this.#tracker.calculator.registry.registerRedirect( this.model, billedModel, this.provider );
                    }

                    this.#tracker.record( billedModel, item.response.usage, {
                        provider    : this.provider,
                        baseUrl     : this.#baseUrl,
                        serviceTier : [ 'batch' ]
                    } );
                }
                else
                {
                    this.#tracker.recordSpendGap(
                        `Batch item '${item.customId}' missing usage for ${this.provider}:${this.model}`,
                        {
                            provider     : this.provider,
                            model        : this.model,
                            customId     : item.customId,
                            usageMissing : true
                        },
                        {
                            threadId : this.#threadId,
                            agentId  : this.#agentId
                        }
                    );
                }
            }

            yield item;
        }
    }
}

export function createMeteredBatchModel(
    inner: BatchProtocol,
    options: MeteredBatchOptions
): MeteredBatchModel
{
    return new MeteredBatchModel( inner, options );
}
