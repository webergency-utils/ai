import type { ModelRequest, ModelResponse } from '../core/types.js';

export type BatchStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired';

export interface BatchRequestItem
{
    customId : string
    request  : ModelRequest
}

export interface BatchRequestCounts
{
    total     : number
    completed : number
    failed    : number
}

export interface BatchJob
{
    id             : string
    provider       : string
    model          : string
    status         : BatchStatus
    requestCounts? : BatchRequestCounts
    outputFileId?  : string
    resultsUrl?    : string
    createdAt?     : string
    completedAt?   : string
    raw?           : unknown
}

export interface BatchResultError
{
    message : string
    code?   : string | number
    raw?    : unknown
}

export interface BatchResultItem
{
    customId  : string
    response? : ModelResponse
    error?    : BatchResultError
}

export interface BatchSubmitOptions
{
    metadata?  : Record<string, string>
    signal?    : AbortSignal
    timeoutMs? : number
}

export interface BatchCallOptions
{
    signal?    : AbortSignal
    timeoutMs? : number
}

export interface BatchWaitOptions
{
    pollIntervalMs? : number
    timeoutMs?      : number
    signal?         : AbortSignal
    onStatus?       : ( job: BatchJob ) => void
}

export interface BatchProtocol
{
    readonly provider : string
    readonly model    : string

    submit( items: BatchRequestItem[], options?: BatchSubmitOptions ): Promise<BatchJob>
    status( jobId: string, options?: BatchCallOptions ): Promise<BatchJob>
    results( jobOrId: string | BatchJob, options?: BatchCallOptions ): AsyncIterable<BatchResultItem>
    cancel( jobId: string, options?: BatchCallOptions ): Promise<BatchJob>
    wait( jobId: string, options?: BatchWaitOptions ): Promise<BatchJob>
}
