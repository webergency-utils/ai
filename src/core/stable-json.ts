function serializeValue( value: unknown, ancestors: WeakSet<object> ): string
{
    if( value === null || value === undefined )
    {
        return String( value );
    }

    if( typeof value === 'object' )
    {
        if( ancestors.has( value ) )
        {
            return '"[Circular]"';
        }

        ancestors.add( value );

        try
        {
            if( Array.isArray( value ) )
            {
                const items = value.map( ( item ) =>
                {
                    return item === undefined ? 'null' : serializeValue( item, ancestors );
                } );

                return `[${items.join( ',' )}]`;
            }

            const record = value as Record<string, unknown>;
            const keys = Object.keys( record ).sort();
            const entries: string[] = [];

            for( const key of keys )
            {
                const entryValue = record[key];

                if( entryValue === undefined || typeof entryValue === 'function' || typeof entryValue === 'symbol' )
                {
                    continue;
                }

                entries.push( `${JSON.stringify( key )}:${serializeValue( entryValue, ancestors )}` );
            }

            return `{${entries.join( ',' )}}`;
        }
        finally
        {
            ancestors.delete( value );
        }
    }

    return JSON.stringify( value ) ?? 'undefined';
}

export function stableStringify( value: unknown ): string
{
    return serializeValue( value, new WeakSet<object>() );
}
