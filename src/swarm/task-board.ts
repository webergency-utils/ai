import { AIError } from '../core/error.js';
import { MemoryDocStore, type IDocumentStore } from '../storage/document.js';
import type { ClaimNextTaskOptions, ClaimTaskOptions, CreateTaskInput, ListTasksFilter, SwarmTask, TaskBoardLike, TaskBoardOptions } from './types.js';

const DEFAULT_COLLECTION = 'swarm_tasks';
const DEFAULT_BOARD_ID = 'default';
const DEFAULT_TTL_MS = 60_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const CAS_MAX_ATTEMPTS = 16;

function newId( prefix: string ): string
{
    if( typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' )
    {
        return `${prefix}_${crypto.randomUUID()}`;
    }

    return `${prefix}_${Date.now()}_${Math.random().toString( 36 ).slice( 2, 10 )}`;
}

export class TaskLeaseError extends AIError
{
    public readonly taskId : string;

    constructor( message: string, taskId: string, details?: unknown )
    {
        super( message, 'SWARM_TASK_LEASE', details );
        this.name = 'TaskLeaseError';
        this.taskId = taskId;
    }
}

export class TaskBoard implements TaskBoardLike
{
    readonly #store        : IDocumentStore;
    readonly #boardId      : string;
    readonly #collection   : string;
    readonly #defaultTtlMs : number;
    readonly #now          : () => number;

    constructor( options: TaskBoardOptions = {} )
    {
        this.#store = options.store ?? new MemoryDocStore();
        this.#boardId = options.boardId ?? DEFAULT_BOARD_ID;
        this.#collection = options.collection ?? DEFAULT_COLLECTION;
        this.#defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
        this.#now = options.now ?? ( () => Date.now() );
    }

    public async create( input: CreateTaskInput ): Promise<SwarmTask>
    {
        const now = this.#now();
        const id = input.id ?? newId( 'task' );
        const task: SwarmTask = {
            id,
            boardId     : this.#boardId,
            title       : input.title,
            ...( input.description !== undefined ? { description : input.description } : {} ),
            status      : 'pending',
            priority    : input.priority ?? 0,
            dependsOn   : [ ...( input.dependsOn ?? [] ) ],
            attempts    : 0,
            maxAttempts : input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
            ...( input.metadata !== undefined ? { metadata : structuredClone( input.metadata ) } : {} ),
            createdAt   : now,
            updatedAt   : now
        };

        const res = await this.#store.conditionalWrite(
            this.#collection,
            this.#docId( id ),
            task as unknown as Record<string, unknown>,
            { expectedVersion : null }
        );

        if( !res.written )
        {
            throw new AIError( `Task '${id}' already exists on board '${this.#boardId}'`, 'SWARM_TASK_EXISTS', { taskId : id } );
        }

        return task;
    }

    public async get( taskId: string ): Promise<SwarmTask | null>
    {
        return this.#store.get<SwarmTask>( this.#collection, this.#docId( taskId ) );
    }

    public async list( filter: ListTasksFilter = {} ): Promise<SwarmTask[]>
    {
        const all = await this.#store.list<SwarmTask>( this.#collection, { boardId : this.#boardId } );
        const filtered = all.filter( ( t ) =>
        {
            if( filter.status !== undefined && t.status !== filter.status ){return false;}

            if( filter.owner !== undefined && t.owner !== filter.owner ){return false;}

            return true;
        } );

        filtered.sort( ( a, b ) =>
        {
            if( b.priority !== a.priority ){return b.priority - a.priority;}

            return a.createdAt - b.createdAt;
        } );

        return filtered;
    }

    public async claim( taskId: string, workerId: string, options: ClaimTaskOptions = {} ): Promise<SwarmTask | null>
    {
        const ttlMs = Math.max( 1, options.ttlMs ?? this.#defaultTtlMs );

        for( let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++ )
        {
            const meta = await this.#store.getWithMeta<SwarmTask>( this.#collection, this.#docId( taskId ) );

            if( !meta ){return null;}

            const task = meta.doc;
            const now = this.#now();
            const isExpired = task.status === 'claimed' && ( task.leaseExpiresAt ?? 0 ) <= now;

            if( task.status !== 'pending' && !isExpired ){return null;}

            if( task.attempts >= task.maxAttempts ){return null;}

            if( !( await this.#dependenciesCompleted( task ) ) ){return null;}

            const updated: SwarmTask = {
                ...task,
                status         : 'claimed',
                owner          : workerId,
                leaseToken     : newId( 'lease' ),
                leaseExpiresAt : now + ttlMs,
                attempts       : task.attempts + 1,
                updatedAt      : now
            };

            const res = await this.#store.conditionalWrite(
                this.#collection,
                this.#docId( taskId ),
                updated as unknown as Record<string, unknown>,
                { expectedVersion : meta.version }
            );

            if( res.written ){return updated;}
        }

        return null;
    }

    public async claimNext( workerId: string, options: ClaimNextTaskOptions = {} ): Promise<SwarmTask | null>
    {
        const tasks = await this.list();
        const now = this.#now();

        for( const task of tasks )
        {
            const isExpired = task.status === 'claimed' && ( task.leaseExpiresAt ?? 0 ) <= now;

            if( task.status !== 'pending' && !isExpired ){continue;}

            if( task.attempts >= task.maxAttempts ){continue;}

            if( options.filter?.owner !== undefined && task.owner !== options.filter.owner ){continue;}

            if( options.filter?.metadata )
            {
                let match = true;

                for( const [ k, v ] of Object.entries( options.filter.metadata ) )
                {
                    if( task.metadata?.[ k ] !== v )
                    {
                        match = false;
                        break;
                    }
                }

                if( !match ){continue;}
            }

            const claimed = await this.claim( task.id, workerId, { ttlMs : options.ttlMs } );

            if( claimed ){return claimed;}
        }

        return null;
    }

    public async heartbeat( taskId: string, workerId: string, leaseToken: string, ttlMs: number = this.#defaultTtlMs ): Promise<SwarmTask>
    {
        return this.#mutateOwned( taskId, workerId, leaseToken, ( task, now ) =>
        {
            return {
                ...task,
                leaseExpiresAt : now + Math.max( 1, ttlMs ),
                updatedAt      : now
            };
        } );
    }

    public async release( taskId: string, workerId: string, leaseToken: string, reason?: string ): Promise<SwarmTask>
    {
        return this.#mutateOwned( taskId, workerId, leaseToken, ( task, now ) =>
        {
            return {
                ...task,
                status         : 'pending',
                owner          : undefined,
                leaseToken     : undefined,
                leaseExpiresAt : undefined,
                ...( reason !== undefined ? { error : reason } : {} ),
                updatedAt      : now
            };
        } );
    }

    public async complete( taskId: string, workerId: string, leaseToken: string, result?: unknown ): Promise<SwarmTask>
    {
        return this.#mutateOwned( taskId, workerId, leaseToken, ( task, now ) =>
        {
            return {
                ...task,
                status         : 'completed',
                leaseToken     : undefined,
                leaseExpiresAt : undefined,
                ...( result !== undefined ? { result : structuredClone( result ) } : {} ),
                updatedAt      : now,
                completedAt    : now
            };
        } );
    }

    public async fail(
        taskId: string,
        workerId: string,
        leaseToken: string,
        error: string,
        options: { requeue? : boolean } = {}
    ): Promise<SwarmTask>
    {
        return this.#mutateOwned( taskId, workerId, leaseToken, ( task, now ) =>
        {
            const shouldRequeue = Boolean( options.requeue ) && task.attempts < task.maxAttempts;

            return {
                ...task,
                status         : shouldRequeue ? 'pending' : 'failed',
                ...( shouldRequeue ? { owner : undefined } : {} ),
                leaseToken     : undefined,
                leaseExpiresAt : undefined,
                error,
                updatedAt      : now
            };
        } );
    }

    public async cancel( taskId: string, reason?: string ): Promise<SwarmTask>
    {
        for( let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++ )
        {
            const meta = await this.#store.getWithMeta<SwarmTask>( this.#collection, this.#docId( taskId ) );

            if( !meta )
            {
                throw new TaskLeaseError( `Task '${taskId}' not found`, taskId );
            }

            const task = meta.doc;

            if( task.status === 'completed' || task.status === 'cancelled' || task.status === 'failed' )
            {
                throw new TaskLeaseError( `Cannot cancel task '${taskId}' in terminal state '${task.status}'`, taskId );
            }

            const updated: SwarmTask = {
                ...task,
                status         : 'cancelled',
                leaseToken     : undefined,
                leaseExpiresAt : undefined,
                ...( reason !== undefined ? { error : reason } : {} ),
                updatedAt      : this.#now()
            };

            const res = await this.#store.conditionalWrite(
                this.#collection,
                this.#docId( taskId ),
                updated as unknown as Record<string, unknown>,
                { expectedVersion : meta.version }
            );

            if( res.written ){return updated;}
        }

        throw new TaskLeaseError( `Contention while cancelling task '${taskId}'`, taskId );
    }

    #docId( taskId: string ): string
    {
        return `${this.#boardId}:${taskId}`;
    }

    async #dependenciesCompleted( task: SwarmTask ): Promise<boolean>
    {
        for( const depId of task.dependsOn )
        {
            const dep = await this.get( depId );

            if( !dep || dep.status !== 'completed' ){return false;}
        }

        return true;
    }

    async #mutateOwned(
        taskId: string,
        workerId: string,
        leaseToken: string,
        updater: ( task: SwarmTask, now: number ) => SwarmTask
    ): Promise<SwarmTask>
    {
        for( let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++ )
        {
            const meta = await this.#store.getWithMeta<SwarmTask>( this.#collection, this.#docId( taskId ) );

            if( !meta )
            {
                throw new TaskLeaseError( `Task '${taskId}' not found`, taskId );
            }

            const task = meta.doc;
            const now = this.#now();

            if( task.status !== 'claimed' || task.owner !== workerId || task.leaseToken !== leaseToken )
            {
                throw new TaskLeaseError(
                    `Worker '${workerId}' does not hold the active lease for task '${taskId}'`,
                    taskId,
                    { owner : task.owner, status : task.status }
                );
            }

            if( ( task.leaseExpiresAt ?? 0 ) <= now )
            {
                throw new TaskLeaseError( `Lease for task '${taskId}' has expired`, taskId, { leaseExpiresAt : task.leaseExpiresAt } );
            }

            const updated = updater( task, now );
            const res = await this.#store.conditionalWrite(
                this.#collection,
                this.#docId( taskId ),
                updated as unknown as Record<string, unknown>,
                { expectedVersion : meta.version }
            );

            if( res.written ){return updated;}
        }

        throw new TaskLeaseError( `Contention while updating lease for task '${taskId}'`, taskId );
    }
}
