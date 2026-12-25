import type { LanguageModel } from '../core/protocol.js';
import type { IDocumentStore } from '../storage/document.js';
import type { SpendTracker } from '../spend/tracker.js';
import type { Agent, AgentConfig } from '../agent/agent.js';
import type { CheckpointManager } from '../agent/checkpoint.js';
import type { Tool } from '../agent/tool.js';
import type { AgentHooks, AgentPhaseConfig } from '../agent/hooks.js';

export type BoardMessage =
    {
        seq       : number
        boardId   : string
        sender    : string
        text      : string
        mentions  : string[]
        timestamp : number
        metadata? : Record<string, unknown>
    }

export type PostMessageInput =
    {
        sender    : string
        text      : string
        mentions? : string[]
        metadata? : Record<string, unknown>
    }

export type ReadBoardOptions =
    {
        since?   : number
        limit?   : number
        sender?  : string
        mention? : string
    }

export type WaitBoardOptions =
    {
        since           : number
        recipient?      : string
        mentionsOnly?   : boolean
        signal?         : AbortSignal
        timeoutMs?      : number
        pollIntervalMs? : number
    }

export type MessageBoardOptions =
    {
        store?      : IDocumentStore
        boardId?    : string
        collection? : string
        now?        : () => number
    }

export type SwarmTaskStatus = 'pending' | 'claimed' | 'completed' | 'failed' | 'cancelled';

export type SwarmTask =
    {
        id              : string
        boardId         : string
        title           : string
        description?    : string
        status          : SwarmTaskStatus
        priority        : number
        dependsOn       : string[]
        owner?          : string
        leaseToken?     : string
        leaseExpiresAt? : number
        attempts        : number
        maxAttempts     : number
        result?         : unknown
        error?          : string
        metadata?       : Record<string, unknown>
        createdAt       : number
        updatedAt       : number
        completedAt?    : number
    }

export type CreateTaskInput =
    {
        id?          : string
        title        : string
        description? : string
        priority?    : number
        dependsOn?   : string[]
        maxAttempts? : number
        metadata?    : Record<string, unknown>
    }

export type ClaimTaskOptions =
    {
        ttlMs? : number
    }

export type ClaimNextTaskOptions =
    {
        ttlMs?  : number
        filter? : { metadata? : Record<string, unknown>, owner? : string }
    }

export type ListTasksFilter =
    {
        status? : SwarmTaskStatus
        owner?  : string
    }

export type TaskBoardOptions =
    {
        store?       : IDocumentStore
        boardId?     : string
        collection?  : string
        defaultTtlMs?: number
        now?         : () => number
    }

export type WorkerState = 'working' | 'waiting' | 'blocked' | 'stopped' | 'killed';

export type SwarmEvent =
    | { type : 'worker:spawned',       name : string, threadId : string, model : string, forkedFrom? : string }
    | { type : 'worker:state',         name : string, from : WorkerState, to : WorkerState }
    | { type : 'worker:model_changed', name : string, fromModel : string, toModel : string, reason? : string }
    | { type : 'worker:blocked',       name : string, error : unknown }
    | { type : 'worker:killed',        name : string }
    | { type : 'board:post',           message : BoardMessage };

export type SwarmEventListener = ( event: SwarmEvent ) => void;

export type WorkerStatusSnapshot =
    {
        name        : string
        role?       : string
        threadId    : string
        state       : WorkerState
        model       : string
        provider    : string
        lastSeenSeq : number
        spendUSD    : number
        turns       : number
        lastError?  : string
        forkedFrom? : string
    }

export type SpawnWorkerSpec =
    {
        name                  : string
        role?                 : string
        brief                 : string
        model?                : LanguageModel
        instructions?         : string
        tools?                : Tool[]
        phases?               : Record<string, AgentPhaseConfig>
        initialPhase?         : string
        hooks?                : AgentHooks | AgentHooks[]
        maxIterations?        : number
        toolConcurrency?      : number
        maxBudgetUSD?         : number
        /** Fork initial conversation checkpoint from an existing worker by roster name. */
        fork?                 : string
        /** Spawn `count` homogeneous copies named `<name>-1`..`<name>-<count>`. */
        count?                : number
        /** Spawn one sharded worker per task (`<name>-1`..`<name>-<k>`). */
        tasks?                : string[]
        /** Disable auto-injected `post_message` / `read_board` tools. */
        injectBoardTools?     : boolean
        /** Disable auto-injected task board tools when `taskBoard` is present. */
        injectTaskTools?      : boolean
        /** Sender tag used when posting the initial brief to the board (default `'coordinator'`). */
        briefSender?          : string
        /** Custom `Agent` factory override; defaults to `new Agent(...)`. */
        agentFactory?         : ( config: AgentConfig, workerName: string ) => Agent
    }

export type SwitchModelOptions =
    {
        reason? : string
        resume? : boolean
    }

export type SwarmSupervisorOptions =
    {
        store?             : IDocumentStore
        board?             : MessageBoardLike
        taskBoard?         : TaskBoardLike
        checkpointManager? : CheckpointManager
        spendTracker?      : SpendTracker
        defaultModel?      : LanguageModel
        maxBudgetUSD?      : number
        boardId?           : string
        onEvent?           : SwarmEventListener
    }

export interface MessageBoardLike
{
    post( input: PostMessageInput ): Promise<BoardMessage>
    read( options?: ReadBoardOptions ): Promise<BoardMessage[]>
    readSeqs( seqs: number[] ): Promise<BoardMessage[]>
    wait( options: WaitBoardOptions ): Promise<BoardMessage[]>
    headSeq(): Promise<number>
}

export interface TaskBoardLike
{
    create( input: CreateTaskInput ): Promise<SwarmTask>
    get( taskId: string ): Promise<SwarmTask | null>
    list( filter?: ListTasksFilter ): Promise<SwarmTask[]>
    claim( taskId: string, workerId: string, options?: ClaimTaskOptions ): Promise<SwarmTask | null>
    claimNext( workerId: string, options?: ClaimNextTaskOptions ): Promise<SwarmTask | null>
    heartbeat( taskId: string, workerId: string, leaseToken: string, ttlMs?: number ): Promise<SwarmTask>
    release( taskId: string, workerId: string, leaseToken: string, reason?: string ): Promise<SwarmTask>
    complete( taskId: string, workerId: string, leaseToken: string, result?: unknown ): Promise<SwarmTask>
    fail( taskId: string, workerId: string, leaseToken: string, error: string, options?: { requeue? : boolean } ): Promise<SwarmTask>
    cancel( taskId: string, reason?: string ): Promise<SwarmTask>
}
