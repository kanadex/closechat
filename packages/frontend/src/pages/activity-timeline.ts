import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ActivityCalendar, ActivitySlice, ActivityWindow } from '@closechat/shared/profile';
import { ApiError, describeError } from '../api.ts';
import { activityPath, activityRange, activityRoute } from '../activity-route.ts';
import { navigate, useRouteVisit } from '../router.tsx';
import { routeVisits, type RouteVisit } from '../route-path.ts';
import { currentDeviceKey, directory } from '../secure-projection.ts';

type Detail = NonNullable<ActivityCalendar['detail']>;
type Selection = { visit: RouteVisit; window: ActivityWindow; year: number; append: boolean };
type Result = { request: Selection; calendar?: ActivityCalendar; pages: Detail[]; error?: string };

function fromLocation(visit: RouteVisit): Selection {
  const range = activityRoute(visit.path);
  const year = range ? Number(range.to.slice(0,4)) : new Date().getFullYear();
  return {visit,year,window:range ?? 'current',append:false};
}

export function useActivityTimeline(username: string) {
  const visit = useRouteVisit();
  const [selection,setSelection] = useState<Selection>();
  const [result,setResult] = useState<Result>();
  const [attempt,retry] = useState(0);
  // Only an explicit append keeps previous sections. History and reload open one interval.
  const request = useMemo(()=>{
    const action = selection?.visit===visit ? selection : undefined;
    return {...(action ?? fromLocation(visit)),restore:!action,attempt};
  },[selection,visit,attempt]);
  const busy = result?.request!==request;
  const calendar = result?.calendar;
  const pages = !busy || request.append ? result?.pages ?? [] : [];

  useEffect(()=>{
    const key = currentDeviceKey();
    let active = true;
    const current = () => active && key===currentDeviceKey();
    async function read() {
      try {
        let target = request.window;
        let overview: ActivityCalendar | undefined;
        if (request.restore && typeof target==='object' && 'from' in target) {
          // A deep link needs the grid, but never the default month's conversations.
          overview = await directory<ActivityCalendar>({action:'activity',username,year:request.year});
          if (!current()) return;
          if (overview.hidden) {
            setResult({request,calendar:overview,pages:[]});
            return;
          }
          const month = target.from.slice(0,7);
          if (target.from===month+'-01' && target.to===activityRange({month},overview.today).to) {
            target={month};
          }
        }
        const year = typeof target==='string' ? request.year
          : Number(('month' in target ? target.month : target.from).slice(0,4));
        const value = await directory<ActivityCalendar>({action:'activity',username,year,window:target});
        if (!current()) return;
        if (value.hidden) {
          setResult({request,calendar:value,pages:[]});
          return;
        }
        const detail = value.detail;
        if (!detail?.endDate) throw new Error('community_pending');
        if (typeof target==='object') {
          const range = activityRange(target,value.today);
          if ((detail.rangeStart ?? detail.date)!==range.from || detail.endDate!==range.to) {
            throw new Error('community_pending');
          }
        }
        const grid = overview ? {...overview,detail} : typeof target==='string' ? value : undefined;
        setResult(previous=>({
          request,calendar:grid ?? previous?.calendar ?? value,
          pages:request.append ? [...(previous?.pages ?? []),detail] : [detail],
        }));
      } catch (reason) {
        if (!current()) return;
        const denied = reason instanceof ApiError && [401,403,404].includes(reason.status);
        setResult(previous=>({
          ...(!denied && previous?.calendar ? {calendar:previous.calendar} : {}),
          request,error:describeError(reason),
          pages:!denied && request.append ? previous?.pages ?? [] : [],
        }));
      }
    }
    // Let synchronous cleanup cancel a superseded selection before sending a device packet.
    queueMicrotask(()=>{ if (current()) void read(); });
    return ()=>{ active=false; };
  },[username,request]);

  const select = useCallback((slice: ActivitySlice, append=false, year?: number)=>{
    if (!calendar) return;
    const single = !append && 'from' in slice && slice.from===slice.to;
    const path = activityPath(visit.path,single ? undefined : activityRange(slice,calendar.today));
    navigate(path,{samePage:true});
    setSelection({visit:routeVisits.get(),window:year ? 'year' : slice,year:year ?? calendar.year,append});
  },[calendar,visit.path]);

  function changeYear(value: string) {
    if (!calendar) return;
    const month = calendar.today.startsWith(value+'-') ? calendar.today.slice(0,7) : value+'-12';
    select({month},false,Number(value));
  }

  return {
    calendar,pages,select,changeYear,append:(slice: ActivitySlice)=>select(slice,true),
    busy,error:busy ? undefined : result.error,
    retry:()=>retry(n=>n+1),
  };
}
