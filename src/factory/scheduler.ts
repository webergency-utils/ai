import { InvalidInputError } from '../core/error.js';
import type { IDocumentStore } from '../storage/document.js';
import type { JobHandler, ScheduledJobRecord } from './types.js';

function matchesCronField( field: string, value: number, min: number, max: number ): boolean
{
    if( field === '*' ){return true;}

    for( const part of field.split( ',' ) )
    {
        if( part.startsWith( '*/' ) )
        {
            const step = Number( part.slice( 2 ) );

            if( !Number.isInteger( step ) || step <= 0 )
            {
                throw new InvalidInputError( `Invalid cron step '${part}'` );
            }

            if( ( value - min ) % step === 0 ){return true;}

            continue;
        }

        if( part.includes( '-' ) )
        {
            const [ rawStart, rawEnd ] = part.split( '-' );
            const start = Number( rawStart );
            const end = Number( rawEnd );

            if( !Number.isInteger( start ) || !Number.isInteger( end ) || start < min || end > max || start > end )
            {
                throw new InvalidInputError( `Invalid cron range '${part}'` );
            }

            if( value >= start && value <= end ){return true;}

            continue;
        }

        const exact = Number( part );

        if( !Number.isInteger( exact ) || exact < min || exact > max )
        {
            throw new InvalidInputError( `Invalid cron value '${part}'` );
        }

        if( value === exact ){return true;}
    }

    return false;
}

export function matchesCron( expression: string, date: Date ): boolean
{
    const fields = expression.trim().split( /\s+/ );

    if( fields.length !== 5 )
    {
        throw new InvalidInputError( `Cron expression must have 5 fields, got '${expression}'` );
    }

    return matchesCronField( fields[ 0 ]!, date.getMinutes(), 0, 59 )
        && matchesCronField( fields[ 1 ]!, date.getHours(), 0, 23 )
        && matchesCronField( fields[ 2 ]!, date.getDate(), 1, 31 )
        && matchesCronField( fields[ 3 ]!, date.getMonth() + 1, 1, 12 )
        && matchesCronField( fields[ 4 ]!, date.getDay(), 0, 6 );
}

interface InternalJob
{
    record       : ScheduledJobRecord
    handler      : JobHandler
    allowOverlap : boolean
    timer?       : ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>
    lastMinute?  : string
}

export interface FactorySchedulerOptions
{
    store?      : IDocumentStore
    collection? : string
    now?        : () => number
}

export class FactoryScheduler
{
    readonly #store?     : IDocumentStore;
    readonly #collection : string;
    readonly #now        : () => number;
    readonly #jobs       = new Map<string, InternalJob>();

    constructor( options: FactorySchedulerOptions = {} )
    {
        this.#store = options.store;
        this.#collection = options.collection ?? 'factory_jobs';
        this.#now = options.now ?? ( () => Date.now() );
    }

    public scheduleInterval( spec: {
        id            : string
        intervalMs    : number
        handler       : JobHandler
        allowOverlap? : boolean
        autoStart?    : boolean
    } ): ScheduledJobRecord
    {
        const record: ScheduledJobRecord = {
            id         : spec.id,
            kind       : 'interval',
            expression : spec.intervalMs,
            runCount   : 0,
            status     : 'active'
        };
        const job: InternalJob = {
            record,
            handler      : spec.handler,
            allowOverlap : spec.allowOverlap ?? false
        };

        if( spec.autoStart !== false )
        {
            job.timer = setInterval( () => {void this.#execute( job );}, Math.max( 1, spec.intervalMs ) );
        }

        this.#jobs.set( spec.id, job );

        return { ...record };
    }

    public scheduleCron( spec: {
        id            : string
        cron          : string
        handler       : JobHandler
        allowOverlap? : boolean
    } ): ScheduledJobRecord
    {
        // Validate expression eagerly.
        matchesCron( spec.cron, new Date( this.#now() ) );

        const record: ScheduledJobRecord = {
            id         : spec.id,
            kind       : 'cron',
            expression : spec.cron,
            runCount   : 0,
            status     : 'active'
        };
        const job: InternalJob = {
            record,
            handler      : spec.handler,
            allowOverlap : spec.allowOverlap ?? false
        };

        this.#jobs.set( spec.id, job );

        return { ...record };
    }

    public scheduleOnce( spec: {
        id         : string
        delayMs    : number
        handler    : JobHandler
        autoStart? : boolean
    } ): ScheduledJobRecord
    {
        const record: ScheduledJobRecord = {
            id         : spec.id,
            kind       : 'once',
            expression : spec.delayMs,
            runCount   : 0,
            status     : 'active'
        };
        const job: InternalJob = {
            record,
            handler      : spec.handler,
            allowOverlap : false
        };

        if( spec.autoStart !== false )
        {
            job.timer = setTimeout( () => {void this.#execute( job );}, Math.max( 0, spec.delayMs ) );
        }

        this.#jobs.set( spec.id, job );

        return { ...record };
    }

    public async tick( date: Date = new Date( this.#now() ) ): Promise<string[]>
    {
        const minuteKey = `${date.getUTCFullYear()}-${date.getUTCMonth()}-${date.getUTCDate()}-${date.getUTCHours()}-${date.getUTCMinutes()}`;
        const triggered: string[] = [];

        for( const job of this.#jobs.values() )
        {
            if( job.record.status === 'cancelled' || job.record.status === 'completed' ){continue;}

            if( job.record.kind === 'cron' && job.lastMinute !== minuteKey && matchesCron( String( job.record.expression ), date ) )
            {
                job.lastMinute = minuteKey;
                await this.#execute( job );
                triggered.push( job.record.id );
            }
        }

        return triggered;
    }

    public cancel( id: string ): boolean
    {
        const job = this.#jobs.get( id );

        if( !job ){return false;}

        if( job.timer !== undefined )
        {
            clearTimeout( job.timer );
            clearInterval( job.timer );
            job.timer = undefined;
        }

        job.record.status = 'cancelled';

        return true;
    }

    public list(): ScheduledJobRecord[]
    {
        return [ ...this.#jobs.values() ].map( ( j ) => {return { ...j.record };} );
    }

    public stopAll(): void
    {
        for( const id of this.#jobs.keys() )
        {
            this.cancel( id );
        }
    }

    async #execute( job: InternalJob ): Promise<void>
    {
        if( job.record.status === 'cancelled' || job.record.status === 'completed' ){return;}

        if( !job.allowOverlap && job.record.status === 'running' ){return;}

        job.record.status = 'running';
        job.record.lastRunAt = this.#now();

        try
        {
            await job.handler( { ...job.record } );
            job.record.runCount += 1;
            job.record.lastError = undefined;
            job.record.status = job.record.kind === 'once' ? 'completed' : 'active';
        }
        catch( err: unknown )
        {
            job.record.runCount += 1;
            job.record.lastError = err instanceof Error ? err.message : String( err );
            job.record.status = job.record.kind === 'once' ? 'completed' : 'active';
        }

        if( this.#store )
        {
            await this.#store.set( this.#collection, job.record.id, { ...job.record } as unknown as Record<string, unknown> );
        }
    }
}
