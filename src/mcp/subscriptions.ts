import type { JSONRPCNotification, MCPSubscriptionFilter } from './types.js';

export type SubscriptionEmitter = ( notification: JSONRPCNotification ) => void;

interface SubscriptionEntry
{
    resources?           : Set<string>
    toolListChanged      : boolean
    resourceListChanged  : boolean
    promptListChanged    : boolean
    emit                 : SubscriptionEmitter
}

export type ParsedSubscriptionFilterResult =
    | { ok: true, filter: MCPSubscriptionFilter }
    | { ok: false, message: string };

/**
 * Validates raw `subscriptions/listen` RPC params into a normalized `MCPSubscriptionFilter`.
 */
export function parseSubscriptionFilter( raw: unknown ): ParsedSubscriptionFilterResult
{
    if( raw === undefined || raw === null )
    {
        return { ok : true, filter : {} };
    }

    if( typeof raw !== 'object' || Array.isArray( raw ) )
    {
        return { ok : false, message : 'subscriptions/listen params must be an object' };
    }

    const input = raw as Record<string, unknown>;
    const filter: MCPSubscriptionFilter = {};

    if( input.resourceSubscriptions !== undefined )
    {
        if( !Array.isArray( input.resourceSubscriptions ) || !input.resourceSubscriptions.every( ( u ) => {return typeof u === 'string' && u.length > 0;} ) )
        {
            return { ok : false, message : "'resourceSubscriptions' must be an array of non-empty strings" };
        }

        filter.resourceSubscriptions = [ ...input.resourceSubscriptions ];
    }

    if( input.toolListChanged !== undefined )
    {
        if( typeof input.toolListChanged !== 'boolean' )
        {
            return { ok : false, message : "'toolListChanged' must be a boolean" };
        }

        filter.toolListChanged = input.toolListChanged;
    }

    if( input.resourceListChanged !== undefined )
    {
        if( typeof input.resourceListChanged !== 'boolean' )
        {
            return { ok : false, message : "'resourceListChanged' must be a boolean" };
        }

        filter.resourceListChanged = input.resourceListChanged;
    }

    if( input.promptListChanged !== undefined )
    {
        if( typeof input.promptListChanged !== 'boolean' )
        {
            return { ok : false, message : "'promptListChanged' must be a boolean" };
        }

        filter.promptListChanged = input.promptListChanged;
    }

    return { ok : true, filter };
}

/**
 * Tracks active MCP 2026 event subscriptions and routes resource / list-changed notifications
 * matching each listener's filter. Errors thrown by closed listeners are swallowed cleanly.
 */
export class SubscriptionManager
{
    readonly #entries = new Map<string, SubscriptionEntry>();

    public get size(): number
    {
        return this.#entries.size;
    }

    public subscribe( filter: MCPSubscriptionFilter, emit: SubscriptionEmitter ): string
    {
        const id = crypto.randomUUID();
        const resources = filter.resourceSubscriptions && filter.resourceSubscriptions.length > 0
            ? new Set( filter.resourceSubscriptions )
            : undefined;

        this.#entries.set( id, {
            resources,
            toolListChanged     : filter.toolListChanged === true,
            resourceListChanged : filter.resourceListChanged === true,
            promptListChanged   : filter.promptListChanged === true,
            emit
        } );

        return id;
    }

    public unsubscribe( subscriptionId: string ): boolean
    {
        return this.#entries.delete( subscriptionId );
    }

    public notifyResourceUpdated( uri: string ): void
    {
        for( const [ id, entry ] of [ ...this.#entries.entries() ] )
        {
            if( !entry.resources?.has( uri ) ){continue;}

            this.#safeEmit( entry, {
                jsonrpc : '2.0',
                method  : 'notifications/resources/updated',
                params  : { uri, subscriptionId : id }
            } );
        }
    }

    public notifyListChanged( kind: 'tools' | 'resources' | 'prompts' ): void
    {
        const method = kind === 'tools'
            ? 'notifications/tools/list_changed'
            : kind === 'resources'
                ? 'notifications/resources/list_changed'
                : 'notifications/prompts/list_changed';

        for( const [ id, entry ] of [ ...this.#entries.entries() ] )
        {
            const matches = kind === 'tools'
                ? entry.toolListChanged
                : kind === 'resources'
                    ? entry.resourceListChanged
                    : entry.promptListChanged;

            if( !matches ){continue;}

            this.#safeEmit( entry, {
                jsonrpc : '2.0',
                method,
                params  : { subscriptionId : id }
            } );
        }
    }

    public clear(): void
    {
        this.#entries.clear();
    }

    #safeEmit( entry: SubscriptionEntry, notification: JSONRPCNotification ): void
    {
        try
        {
            entry.emit( notification );
        }
        catch
        {
            // Swallow errors from closed or disconnected listeners.
        }
    }
}
