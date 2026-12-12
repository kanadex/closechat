/*
 * Shared admin list surface. Desktop uses Fluent DataGrid with explicit column minima;
 * narrow screens render the same column definitions as cards instead of squeezing cells.
 * Page data and action callbacks remain owned by the calling page.
 */
import type { ComponentProps, ReactNode } from 'react';
import {
  DataGrid, DataGridBody, DataGridCell, DataGridHeader, DataGridHeaderCell, DataGridRow,
  makeStyles, tokens, type TableColumnDefinition,
} from '@fluentui/react-components';

export interface AdminColumn<T> {
  key: string;
  label: string;
  minWidth: number;
  render: (item: T) => ReactNode;
}

const useStyles = makeStyles({
  desktop: {
    display: 'block', border: '1px solid ' + tokens.colorNeutralStroke2,
    borderRadius: tokens.borderRadiusLarge, backgroundColor: tokens.colorNeutralBackground1,
    overflow: 'hidden',
    '@media (max-width: 959px)': { display: 'none' },
  },
  scroll: { overflowX: 'auto', maxWidth: '100%' },
  mobile: {
    display: 'none', flexDirection: 'column', gap: '10px', minWidth: 0,
    '@media (max-width: 959px)': { display: 'flex' },
  },
  card: {
    display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0,
    padding: '12px', border: '1px solid ' + tokens.colorNeutralStroke2,
    borderRadius: tokens.borderRadiusLarge, backgroundColor: tokens.colorNeutralBackground1,
  },
  field: { display: 'grid', gridTemplateColumns: 'minmax(84px, 0.38fr) minmax(0, 1fr)', gap: '10px', minWidth: 0, alignItems: 'start' },
  label: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeBase200 },
  value: { minWidth: 0, overflowWrap: 'anywhere' },
});

export function AdminDataTable<T>({
  items, columns, getRowId, ariaLabel, minWidth = 680, sortable = false,
}: {
  items: T[];
  columns: AdminColumn<T>[];
  getRowId: (item: T) => string;
  ariaLabel: string;
  minWidth?: number;
  sortable?: boolean;
}) {
  const styles = useStyles();
  const definitions: TableColumnDefinition<T>[] = columns.map(column => ({
    columnId: column.key,
    compare: () => 0,
    renderHeaderCell: () => column.label,
    renderCell: item => <div className={styles.value}>{column.render(item)}</div>,
  }));
  const sizing = Object.fromEntries(columns.map(column => [column.key, { minWidth: column.minWidth, defaultWidth: column.minWidth }])) as
    NonNullable<ComponentProps<typeof DataGrid>['columnSizingOptions']>;

  return <>
    <div className={styles.desktop}>
      <div className={styles.scroll}>
        <DataGrid items={items} columns={definitions} getRowId={getRowId} sortable={sortable}
          focusMode="composite" resizableColumns columnSizingOptions={sizing} style={{ minWidth }} aria-label={ariaLabel}>
          <DataGridHeader><DataGridRow>{({ renderHeaderCell }) =>
            <DataGridHeaderCell>{renderHeaderCell()}</DataGridHeaderCell>}</DataGridRow></DataGridHeader>
          <DataGridBody<T>>{({ item, rowId }) => <DataGridRow<T> key={rowId}>
            {({ renderCell }) => <DataGridCell>{renderCell(item)}</DataGridCell>}
          </DataGridRow>}</DataGridBody>
        </DataGrid>
      </div>
    </div>
    <div className={styles.mobile} role="list" aria-label={ariaLabel}>
      {items.map(item => <article className={styles.card} role="listitem" key={getRowId(item)} data-admin-row={getRowId(item)}>
        {columns.map(column => <div className={styles.field} key={column.key} data-admin-column={column.key}>
          <span className={styles.label}>{column.label}</span>
          <div className={styles.value}>{column.render(item)}</div>
        </div>)}
      </article>)}
    </div>
  </>;
}
