export type WorktreeInfo =
    {
        name?   : string
        path    : string
        branch? : string
        head?   : string
        bare?   : boolean
    }

export type CreateWorktreeOptions =
    {
        branch?  : string
        baseRef? : string
    }

export type RemoveWorktreeOptions =
    {
        force?        : boolean
        deleteBranch? : boolean
    }

export type ExecOptions =
    {
        cwd?            : string
        env?            : NodeJS.ProcessEnv
        timeoutMs?      : number
        maxOutputBytes? : number
        signal?         : AbortSignal
    }

export type ExecResult =
    {
        stdout    : string
        stderr    : string
        exitCode  : number | null
        signal    : NodeJS.Signals | null
        timedOut  : boolean
        truncated : boolean
    }

export type DaemonStatus = 'running' | 'exited';

export type DaemonHandle =
    {
        readonly id : string
        status() : DaemonStatus
        readOutput() : { stdout : string, stderr : string }
        waitForExit() : Promise<ExecResult>
        kill( signal?: NodeJS.Signals ) : void
    }

export type WorkspaceToolsOptions =
    {
        allowShell?             : boolean
        requireWriteApproval?   : boolean
        requireCommandApproval? : boolean
        maxFileBytes?           : number
        maxCommandTimeoutMs?    : number
    }

export type ScheduledJobKind = 'interval' | 'cron' | 'once';

export type ScheduledJobRecord =
    {
        id         : string
        kind       : ScheduledJobKind
        expression : string | number
        runCount   : number
        lastRunAt? : number
        lastError? : string
        status     : 'active' | 'running' | 'completed' | 'cancelled'
    }

export type JobHandler = ( job: ScheduledJobRecord ) => Promise<void> | void;
