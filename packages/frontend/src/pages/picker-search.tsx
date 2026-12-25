/** The symbol sheet includes the height of this field in its scroll coordinates. */
import { Input, makeStyles } from '@fluentui/react-components';
import { SearchRegular } from '@fluentui/react-icons';

export const searchHeight = 42;
const useStyles = makeStyles({
  searchBox: { height: searchHeight + 'px', flexShrink:0, display: 'flex', alignItems:'center' },
  search: { width:'100%', borderRadius:'18px', marginBlock:'3px 6px',
    '@media (max-width: 767px)': { '& input': { fontSize:'16px' } } },
});

export function PickerSearch({label,value,change,onFocus}: {
  label:string; value:string; change:(value:string)=>void; onFocus?:()=>void;
}) {
  const styles = useStyles();
  return <div className={styles.searchBox}>
    <Input className={styles.search} type="search" placeholder="搜索" aria-label={label} value={value}
      contentBefore={<SearchRegular/>} onFocus={onFocus} onChange={(_,data)=>change(data.value)}/>
  </div>;
}
