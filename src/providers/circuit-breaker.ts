export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerOptions
{
    failureThreshold?         : number
    resetTimeoutMs?           : number
    halfOpenSuccessThreshold? : number
    now?                      : () => number
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_RESET_TIMEOUT_MS = 30_000;
const DEFAULT_HALF_OPEN_SUCCESS_THRESHOLD = 1;

export class CircuitBreaker
{
    readonly #failureThreshold         : number;
    readonly #resetTimeoutMs           : number;
    readonly #halfOpenSuccessThreshold : number;
    readonly #now                      : () => number;
    #state                             : CircuitState = 'closed';
    #failureCount                      = 0;
    #halfOpenSuccessCount              = 0;
    #openedAt?                         : number;

    constructor( options: CircuitBreakerOptions = {} )
    {
        this.#failureThreshold = Math.max( 1, options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD );
        this.#resetTimeoutMs = Math.max( 0, options.resetTimeoutMs ?? DEFAULT_RESET_TIMEOUT_MS );
        this.#halfOpenSuccessThreshold = Math.max( 1, options.halfOpenSuccessThreshold ?? DEFAULT_HALF_OPEN_SUCCESS_THRESHOLD );
        this.#now = options.now ?? Date.now;
    }

    public get state(): CircuitState
    {
        this.#refreshState();

        return this.#state;
    }

    public get failureCount(): number
    {
        return this.#failureCount;
    }

    public get openedAt(): number | undefined
    {
        return this.#openedAt;
    }

    public canAttempt(): boolean
    {
        this.#refreshState();

        return this.#state !== 'open';
    }

    public recordSuccess(): void
    {
        this.#refreshState();

        if( this.#state === 'half_open' )
        {
            this.#halfOpenSuccessCount += 1;

            if( this.#halfOpenSuccessCount >= this.#halfOpenSuccessThreshold )
            {
                this.reset();
            }

            return;
        }

        this.#failureCount = 0;
        this.#openedAt = undefined;
    }

    public recordFailure(): void
    {
        this.#refreshState();
        this.#failureCount += 1;

        if( this.#state === 'half_open' || this.#failureCount >= this.#failureThreshold )
        {
            this.#state = 'open';
            this.#openedAt = this.#now();
            this.#halfOpenSuccessCount = 0;
        }
    }

    public reset(): void
    {
        this.#state = 'closed';
        this.#failureCount = 0;
        this.#halfOpenSuccessCount = 0;
        this.#openedAt = undefined;
    }

    #refreshState(): void
    {
        if( this.#state === 'open' && this.#openedAt !== undefined )
        {
            if( this.#now() - this.#openedAt >= this.#resetTimeoutMs )
            {
                this.#state = 'half_open';
                this.#halfOpenSuccessCount = 0;
            }
        }
    }
}
