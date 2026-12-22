import { CancelledError, ProviderError, TimeoutError } from '../core/error.js';
import { createNDJSONDecoder } from '../core/ndjson.js';
import { BaseTransport } from '../providers/base.js';
import type {
    BatchCallOptions,
    BatchJob,
    BatchProtocol,
    BatchRequestCounts,
    BatchRequestItem,
    BatchResultItem,
    BatchStatus,
    BatchSubmitOptions,
    BatchWaitOptions
} from './types.js';

export const TERMINAL_BATCH_STATUSES: ReadonlySet<BatchStatus> = new Set( [
    'completed',
    'failed',
    'cancelled',
    'expired'
] );

const DEFAULT_POLL_INTERVAL_MS = 5_000;

export function isTerminalBatchStatus( status: BatchStatus ): boolean
{
    return TERMINAL_BATCH_STATUSES.has( status );
}

export abstract class BaseBatchAdapter extends BaseTransport implements BatchProtocol
{
    public abstract submit( items: BatchRequestItem[], options?: BatchSubmitOptions ): Promise<BatchJob>;
    public abstract status( jobId: string, options?: BatchCallOptions ): Promise<BatchJob>;
    public abstract results( jobOrId: string | BatchJob, options?: BatchCallOptions ): AsyncIterable<BatchResultItem>;
    public abstract cancel( jobId: string, options?: BatchCallOptions ): Promise<BatchJob>;

    public async wait( jobId: string, options: BatchWaitOptions = {} ): Promise<BatchJob>
    {
        const pollIntervalMs = Math.max( 0, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS );
        const deadline = options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined;

        while( true )
        {
            if( options.signal?.aborted )
            {
                throw new CancelledError( 'Batch wait cancelled', options.signal.reason );
            }

            let remaining: number | undefined;

            if( deadline !== undefined )
            {
                remaining = deadline - Date.now();

                if( remaining <= 0 )
                {
                    throw new TimeoutError(
                        `Batch job '${jobId}' timed out after ${options.timeoutMs}ms`,
                        'total',
                        options.timeoutMs!
                    );
                }
            }

            const job = await this.status( jobId, {
                signal    : options.signal,
                timeoutMs : remaining
            } );

            options.onStatus?.( job );

            if( isTerminalBatchStatus( job.status ) )
            {
                return job;
            }

            const sleepMs = deadline !== undefined
                ? Math.min( pollIntervalMs, Math.max( 0, deadline - Date.now() ) )
                : pollIntervalMs;

            if( deadline !== undefined && deadline - Date.now() <= 0 )
            {
                throw new TimeoutError(
                    `Batch job '${jobId}' timed out after ${options.timeoutMs}ms`,
                    'total',
                    options.timeoutMs!
                );
            }

            await this.#sleep( sleepMs, options.signal );
        }
    }

    protected async* decodeNDJSONBody(
        body: ReadableStream<Uint8Array> | null,
        status: number
    ): AsyncGenerator<Record<string, unknown>, void, unknown>
    {
        if( !body )
        {
            throw new ProviderError( this.provider, 'Batch results response had no body', status );
        }

        const reader = body.getReader();
        const textDecoder = new TextDecoder();
        const ndjson = createNDJSONDecoder();

        try
        {
            while( true )
            {
                const { done, value } = await reader.read();

                if( done ){break;}

                const text = textDecoder.decode( value, { stream : true } );

                for( const line of ndjson.push( text ) )
                {
                    yield this.#parseLine( line, status );
                }
            }

            const tail = textDecoder.decode();

            if( tail )
            {
                for( const line of ndjson.push( tail ) )
                {
                    yield this.#parseLine( line, status );
                }
            }

            for( const line of ndjson.flush() )
            {
                yield this.#parseLine( line, status );
            }
        }
        finally
        {
            try
            {
                await reader.cancel();
            }
            catch
            {
                // Already closed.
            }

            try
            {
                reader.releaseLock();
            }
            catch
            {
                // Already released.
            }
        }
    }

    protected normalizeCounts(
        total?: number,
        completed?: number,
        failed?: number
    ): BatchRequestCounts | undefined
    {
        if( total === undefined && completed === undefined && failed === undefined )
        {
            return undefined;
        }

        return {
            total     : total ?? 0,
            completed : completed ?? 0,
            failed    : failed ?? 0
        };
    }

    #parseLine( line: string, status: number ): Record<string, unknown>
    {
        try
        {
            return JSON.parse( line ) as Record<string, unknown>;
        }
        catch( error )
        {
            throw new ProviderError(
                this.provider,
                `Failed to parse batch NDJSON line: ${error instanceof Error ? error.message : String( error )}`,
                status,
                { line }
            );
        }
    }

    async #sleep( ms: number, signal?: AbortSignal ): Promise<void>
    {
        if( ms <= 0 ){return;}

        if( signal?.aborted )
        {
            throw new CancelledError( 'Batch wait cancelled', signal.reason );
        }

        await new Promise<void>( ( resolve, reject ) =>
        {
            const timer = setTimeout( () =>
            {
                signal?.removeEventListener( 'abort', onAbort );
                resolve();
            }, ms );

            const onAbort = (): void =>
            {
                clearTimeout( timer );
                reject( new CancelledError( 'Batch wait cancelled', signal?.reason ) );
            };

            signal?.addEventListener( 'abort', onAbort, { once : true } );
        } );
    }
}
