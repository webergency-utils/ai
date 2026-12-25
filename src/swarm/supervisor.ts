import { AIError, CancelledError } from '../core/error.js';
import type { LanguageModel } from '../core/protocol.js';
import { Agent, type AgentConfig } from '../agent/agent.js';
import { CheckpointManager } from '../agent/checkpoint.js';
import { createTool, type Tool } from '../agent/tool.js';
import { MemoryDocStore, type IDocumentStore } from '../storage/document.js';
import { SpendTracker } from '../spend/tracker.js';
import { MessageBoard } from './message-board.js';
import type 
{
    BoardMessage,
    MessageBoardLike,
    SpawnWorkerSpec,
    SwarmEvent,
    SwarmEventListener,
    SwarmSupervisorOptions,
    SwitchModelOptions,
    TaskBoardLike,
    WorkerState,
    WorkerStatusSnapshot
} from './types.js';

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

interface ManagedWorker
{
    name           : string
    baseName       : string
    role?          : string
    threadId       : string
    agent          : Agent
    tracker        : SpendTracker
    state          : WorkerState
    lastSeenSeq    : number
    turns          : number
    lastError?     : string
    forkedFrom?    : string
    controller     : AbortController
    loopPromise?   : Promise<void>
    pendingWake?   : BoardMessage[]
}

function validateWorkerName( name: string ): void
{
    if( name === 'all' || !WORKER_NAME_RE.test( name ) )
    {
        throw new AIError(
            `Invalid worker name '${name}': must match ${WORKER_NAME_RE.source} and not be 'all'`,
            'SWARM_INVALID_NAME',
            { name }
        );
    }
}

function formatMessagesForWorker( messages: BoardMessage[] ): string
{
    return messages.map( ( m ) => {return `[#${m.seq} ${m.sender}]: ${m.text}`;} ).join( '\n' );
}

function buildBoardTools( workerName: string, board: MessageBoardLike ): Tool[]
{
    return [
        createTool<{ text: string, mentions?: string[] }, BoardMessage>( {
            name        : 'post_message',
            description : 'Post a message to the shared swarm board (use @name or @all to wake peers).',
            parameters  : {
                type       : 'object',
                properties : {
                    text     : { type : 'string', description : 'Message text' },
                    mentions : { type : 'array', items : { type : 'string' }, description : 'Optional explicit mentions' }
                },
                required : [ 'text' ]
            },
            execute : async ( args ) =>
            {
                return await board.post( { sender : workerName, text : args.text, mentions : args.mentions } );
            }
        } ),
        createTool<{ since?: number, limit?: number }, BoardMessage[]>( {
            name        : 'read_board',
            description : 'Read messages from the shared swarm board.',
            parameters  : {
                type       : 'object',
                properties : {
                    since : { type : 'number', description : 'Return messages strictly after this seq' },
                    limit : { type : 'number', description : 'Max messages to return' }
                }
            },
            execute : async ( args ) =>
            {
                return await board.read( { since : args.since, limit : args.limit } );
            }
        } )
    ];
}

function buildTaskTools( workerName: string, taskBoard: TaskBoardLike ): Tool[]
{
    return [
        createTool<{ taskId: string, ttlMs?: number }, unknown>( {
            name        : 'claim_task',
            description : 'Atomically claim a task by id with a lease.',
            parameters  : {
                type       : 'object',
                properties : {
                    taskId : { type : 'string' },
                    ttlMs  : { type : 'number' }
                },
                required : [ 'taskId' ]
            },
            execute : async ( args ) =>
            {
                return await taskBoard.claim( args.taskId, workerName, { ttlMs : args.ttlMs } );
            }
        } ),
        createTool<{ ttlMs?: number }, unknown>( {
            name        : 'claim_next_task',
            description : 'Atomically claim the next available task from the queue.',
            parameters  : {
                type       : 'object',
                properties : {
                    ttlMs : { type : 'number' }
                }
            },
            execute : async ( args ) =>
            {
                return await taskBoard.claimNext( workerName, { ttlMs : args.ttlMs } );
            }
        } ),
        createTool<{ taskId: string, leaseToken: string, result?: unknown }, unknown>( {
            name        : 'complete_task',
            description : 'Mark a leased task as completed.',
            parameters  : {
                type       : 'object',
                properties : {
                    taskId     : { type : 'string' },
                    leaseToken : { type : 'string' },
                    result     : {}
                },
                required : [ 'taskId', 'leaseToken' ]
            },
            execute : async ( args ) =>
            {
                return await taskBoard.complete( args.taskId, workerName, args.leaseToken, args.result );
            }
        } ),
        createTool<{ taskId: string, leaseToken: string, reason?: string }, unknown>( {
            name        : 'release_task',
            description : 'Release a leased task back to pending.',
            parameters  : {
                type       : 'object',
                properties : {
                    taskId     : { type : 'string' },
                    leaseToken : { type : 'string' },
                    reason     : { type : 'string' }
                },
                required : [ 'taskId', 'leaseToken' ]
            },
            execute : async ( args ) =>
            {
                return await taskBoard.release( args.taskId, workerName, args.leaseToken, args.reason );
            }
        } ),
        createTool<{ status?: 'pending' | 'claimed' | 'completed' | 'failed' | 'cancelled' }, unknown>( {
            name        : 'list_tasks',
            description : 'List tasks on the shared task board.',
            parameters  : {
                type       : 'object',
                properties : {
                    status : { type : 'string' }
                }
            },
            execute : async ( args ) =>
            {
                return await taskBoard.list( args.status ? { status : args.status } : undefined );
            }
        } )
    ];
}

export class SwarmSupervisor
{
    readonly #store             : IDocumentStore;
    readonly #board             : MessageBoardLike;
    readonly #taskBoard?        : TaskBoardLike;
    readonly #checkpointManager : CheckpointManager;
    readonly #spendTracker      : SpendTracker;
    readonly #defaultModel?     : LanguageModel;
    readonly #listeners         = new Set<SwarmEventListener>();
    readonly #workers           = new Map<string, ManagedWorker>();

    constructor( options: SwarmSupervisorOptions = {} )
    {
        this.#store = options.store ?? new MemoryDocStore();
        this.#board = options.board ?? new MessageBoard( { store : this.#store, boardId : options.boardId } );
        this.#taskBoard = options.taskBoard;
        this.#checkpointManager = options.checkpointManager ?? new CheckpointManager( this.#store );
        this.#spendTracker = options.spendTracker ?? new SpendTracker(
            options.maxBudgetUSD !== undefined
                ? { maxBudgetUSD : options.maxBudgetUSD, categoryBudgets : { model : options.maxBudgetUSD } }
                : {}
        );
        this.#defaultModel = options.defaultModel;

        if( options.onEvent )
        {
            this.#listeners.add( options.onEvent );
        }
    }

    public get board(): MessageBoardLike
    {
        return this.#board;
    }

    public get taskBoard(): TaskBoardLike | undefined
    {
        return this.#taskBoard;
    }

    public get checkpointManager(): CheckpointManager
    {
        return this.#checkpointManager;
    }

    public get spendTracker(): SpendTracker
    {
        return this.#spendTracker;
    }

    public onEvent( listener: SwarmEventListener ): () => void
    {
        this.#listeners.add( listener );

        return () => {this.#listeners.delete( listener );};
    }

    public async spawn( spec: SpawnWorkerSpec ): Promise<string[]>
    {
        const model = spec.model ?? this.#defaultModel;

        if( !model )
        {
            throw new AIError( `Cannot spawn '${spec.name}' without a model or supervisor defaultModel`, 'SWARM_MISSING_MODEL' );
        }

        const targets: Array<{ name : string, brief : string }> = [];

        if( spec.tasks && spec.tasks.length > 0 )
        {
            for( let i = 0; i < spec.tasks.length; i++ )
            {
                targets.push( {
                    name  : `${spec.name}-${i + 1}`,
                    brief : `${spec.brief}\n\nAssigned slice:\n${spec.tasks[ i ]}`
                } );
            }
        }
        else if( spec.count !== undefined && spec.count > 1 )
        {
            for( let i = 0; i < spec.count; i++ )
            {
                targets.push( { name : `${spec.name}-${i + 1}`, brief : spec.brief } );
            }
        }
        else
        {
            targets.push( { name : spec.name, brief : spec.brief } );
        }

        for( const target of targets )
        {
            validateWorkerName( target.name );

            const existing = this.#workers.get( target.name );

            if( existing && existing.state !== 'killed' )
            {
                throw new AIError( `Worker '${target.name}' is already registered in swarm`, 'SWARM_DUPLICATE_WORKER', { name : target.name } );
            }
        }

        const sourceWorker = spec.fork ? this.#workers.get( spec.fork ) : undefined;

        if( spec.fork && !sourceWorker )
        {
            throw new AIError( `Cannot fork from unknown worker '${spec.fork}'`, 'SWARM_UNKNOWN_WORKER', { fork : spec.fork } );
        }

        const spawnedNames: string[] = [];
        const sender = spec.briefSender ?? 'coordinator';

        for( const target of targets )
        {
            const threadId = `swarm_${target.name}_${Date.now()}_${Math.random().toString( 36 ).slice( 2, 7 )}`;

            if( sourceWorker )
            {
                await this.#checkpointManager.forkThread( sourceWorker.threadId, threadId );
            }

            const workerTracker = this.#spendTracker.getThreadTracker(
                threadId,
                spec.maxBudgetUSD !== undefined
                    ? { maxBudgetUSD : spec.maxBudgetUSD, categoryBudgets : { model : spec.maxBudgetUSD } }
                    : undefined
            );

            const tools: Tool[] = [ ...( spec.tools ?? [] ) ];

            if( spec.injectBoardTools !== false )
            {
                tools.push( ...buildBoardTools( target.name, this.#board ) );
            }

            if( this.#taskBoard && spec.injectTaskTools !== false )
            {
                tools.push( ...buildTaskTools( target.name, this.#taskBoard ) );
            }

            const agentConfig: AgentConfig = {
                model,
                instructions      : spec.instructions,
                tools,
                phases            : spec.phases,
                initialPhase      : spec.initialPhase,
                hooks             : spec.hooks,
                maxIterations     : spec.maxIterations,
                toolConcurrency   : spec.toolConcurrency,
                checkpointManager : this.#checkpointManager,
                spendTracker      : workerTracker
            };

            const agent = spec.agentFactory
                ? spec.agentFactory( agentConfig, target.name )
                : new Agent( agentConfig );

            const startSeq = await this.#board.headSeq();
            const worker: ManagedWorker = {
                name        : target.name,
                baseName    : spec.name,
                role        : spec.role,
                threadId,
                agent,
                tracker     : workerTracker,
                state       : 'waiting',
                lastSeenSeq : startSeq,
                turns       : 0,
                ...( sourceWorker ? { forkedFrom : sourceWorker.name } : {} ),
                controller  : new AbortController()
            };

            this.#workers.set( target.name, worker );
            this.#emit( {
                type  : 'worker:spawned',
                name  : target.name,
                threadId,
                model : model.model,
                ...( sourceWorker ? { forkedFrom : sourceWorker.name } : {} )
            } );

            const briefMsg = await this.#board.post( {
                sender,
                text     : `@${target.name} ${target.brief}`,
                mentions : [ target.name ]
            } );

            this.#emit( { type : 'board:post', message : briefMsg } );
            this.#startLoop( worker );
            spawnedNames.push( target.name );
        }

        return spawnedNames;
    }

    public async switchModel( target: string, newModel: LanguageModel, options: SwitchModelOptions = {} ): Promise<string[]>
    {
        const matched = this.#resolveTargets( target );
        const switched: string[] = [];

        for( const worker of matched )
        {
            const fromModel = worker.agent.getModel().model;

            worker.agent.setModel( newModel );
            this.#emit( {
                type    : 'worker:model_changed',
                name    : worker.name,
                fromModel,
                toModel : newModel.model,
                ...( options.reason !== undefined ? { reason : options.reason } : {} )
            } );

            if( options.resume !== false && ( worker.state === 'stopped' || worker.state === 'blocked' ) )
            {
                worker.lastError = undefined;
                worker.controller = new AbortController();
                const notice = await this.#board.post( {
                    sender   : 'coordinator',
                    text     : `@${worker.name} model switched from '${fromModel}' to '${newModel.model}'${options.reason ? ` (${options.reason})` : ''}. Please resume your work.`,
                    mentions : [ worker.name ]
                } );

                this.#emit( { type : 'board:post', message : notice } );
                this.#startLoop( worker );
            }

            switched.push( worker.name );
        }

        return switched;
    }

    public async wake( name: string, message?: string, sender: string = 'coordinator' ): Promise<void>
    {
        const worker = this.#requireWorker( name );

        if( worker.state === 'killed' )
        {
            throw new AIError( `Cannot wake killed worker '${name}'`, 'SWARM_WORKER_KILLED', { name } );
        }

        if( message !== undefined )
        {
            const posted = await this.#board.post( {
                sender,
                text     : message.toLowerCase().includes( `@${name.toLowerCase()}` ) ? message : `@${name} ${message}`,
                mentions : [ name ]
            } );

            this.#emit( { type : 'board:post', message : posted } );
        }

        if( worker.state === 'stopped' || worker.state === 'blocked' )
        {
            worker.lastError = undefined;
            worker.controller = new AbortController();
            this.#startLoop( worker );
        }
    }

    public async stop( name: string ): Promise<void>
    {
        const worker = this.#requireWorker( name );

        if( worker.state === 'killed' || worker.state === 'stopped' ){return;}

        worker.controller.abort( new CancelledError( `Worker '${name}' stopped` ) );
        await worker.loopPromise?.catch( () => {} );
        worker.loopPromise = undefined;
        this.#setState( worker, 'stopped' );
    }

    public async kill( name: string ): Promise<void>
    {
        const worker = this.#requireWorker( name );

        if( worker.state === 'killed' ){return;}

        worker.controller.abort( new CancelledError( `Worker '${name}' killed` ) );
        await worker.loopPromise?.catch( () => {} );
        worker.loopPromise = undefined;
        this.#setState( worker, 'killed' );
        this.#emit( { type : 'worker:killed', name } );
    }

    public async killAll(): Promise<void>
    {
        const names = [ ...this.#workers.keys() ];

        await Promise.all( names.map( ( name ) => {return this.kill( name );} ) );
    }

    public getWorker( name: string ): WorkerStatusSnapshot | undefined
    {
        const worker = this.#workers.get( name );

        return worker ? this.#snapshot( worker ) : undefined;
    }

    public status(): WorkerStatusSnapshot[]
    {
        return [ ...this.#workers.values() ].map( ( w ) => {return this.#snapshot( w );} );
    }

    public async waitForIdle( options: { timeoutMs? : number, signal? : AbortSignal } = {} ): Promise<boolean>
    {
        const deadline = options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined;

        for( ;; )
        {
            if( options.signal?.aborted )
            {
                throw new CancelledError( 'waitForIdle aborted', options.signal.reason );
            }

            const hasWorking = [ ...this.#workers.values() ].some( ( w ) => {return w.state === 'working';} );

            if( !hasWorking ){return true;}

            if( deadline !== undefined && Date.now() >= deadline ){return false;}

            await new Promise<void>( ( resolve ) => {setTimeout( resolve, 10 );} );
        }
    }

    #startLoop( worker: ManagedWorker ): void
    {
        if( worker.loopPromise ){return;}

        const signal = worker.controller.signal;

        worker.loopPromise = ( async (): Promise<void> =>
        {
            try
            {
                while( !signal.aborted )
                {
                    this.#setState( worker, 'waiting' );

                    const incoming = await this.#board.wait( {
                        since        : worker.lastSeenSeq,
                        recipient    : worker.name,
                        mentionsOnly : true,
                        signal
                    } );

                    if( signal.aborted ){break;}

                    if( incoming.length === 0 ){continue;}

                    worker.lastSeenSeq = incoming[ incoming.length - 1 ]!.seq;
                    this.#setState( worker, 'working' );

                    await worker.agent.run(
                        formatMessagesForWorker( incoming ),
                        {
                            threadId : worker.threadId,
                            agentId  : worker.name,
                            signal
                        }
                    );

                    worker.turns += 1;
                }
            }
            catch( err: unknown )
            {
                if( err instanceof CancelledError || signal.aborted )
                {
                    return;
                }

                worker.lastError = err instanceof Error ? err.message : String( err );
                this.#setState( worker, 'blocked' );
                this.#emit( { type : 'worker:blocked', name : worker.name, error : err } );
            }
            finally
            {
                worker.loopPromise = undefined;
            }
        } )();
    }

    #resolveTargets( target: string ): ManagedWorker[]
    {
        const allLive = [ ...this.#workers.values() ].filter( ( w ) => {return w.state !== 'killed';} );

        if( target === 'all' ){return allLive;}

        const exact = this.#workers.get( target );

        if( exact && exact.state !== 'killed' ){return [ exact ];}

        const group = allLive.filter( ( w ) => {return w.baseName === target;} );

        if( group.length > 0 ){return group;}

        throw new AIError( `No live worker or group matching '${target}'`, 'SWARM_UNKNOWN_WORKER', { target } );
    }

    #requireWorker( name: string ): ManagedWorker
    {
        const worker = this.#workers.get( name );

        if( !worker )
        {
            throw new AIError( `Unknown worker '${name}'`, 'SWARM_UNKNOWN_WORKER', { name } );
        }

        return worker;
    }

    #setState( worker: ManagedWorker, next: WorkerState ): void
    {
        if( worker.state === next ){return;}

        const prev = worker.state;

        worker.state = next;
        this.#emit( { type : 'worker:state', name : worker.name, from : prev, to : next } );
    }

    #snapshot( worker: ManagedWorker ): WorkerStatusSnapshot
    {
        const model = worker.agent.getModel();

        return {
            name        : worker.name,
            ...( worker.role !== undefined ? { role : worker.role } : {} ),
            threadId    : worker.threadId,
            state       : worker.state,
            model       : model.model,
            provider    : model.provider,
            lastSeenSeq : worker.lastSeenSeq,
            spendUSD    : worker.tracker.totalSpendUSD,
            turns       : worker.turns,
            ...( worker.lastError !== undefined ? { lastError : worker.lastError } : {} ),
            ...( worker.forkedFrom !== undefined ? { forkedFrom : worker.forkedFrom } : {} )
        };
    }

    #emit( event: SwarmEvent ): void
    {
        for( const listener of this.#listeners )
        {
            listener( event );
        }
    }
}
