import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ActivityCalendar, ActivitySlice, ActivityWindow } from '@closechat/shared/profile';
import { ApiError, describeError } from '../api.ts';
import { activityPath, activityRange, activityRoute } from '../activity-route.ts';
import { navigate, useRouteVisit } from '../router.tsx';
import { routeVisits, type RouteVisit } from '../route-path.ts';
import { currentDeviceKey, directory } from '../secure-projection.ts';

type Detail = NonNullable<ActivityCalendar['detail']>;
type Selection = { visit: RouteVisit; window: ActivityWindow; year: number; mode: 'calendar' | 'period' | 'append' };
type Result = { request: Selection; calendar?: ActivityCalendar; pages: Detail[]; error?: string };

function fromLocation(visit: RouteVisit): Selection {
  const range = activityRoute(visit.path);
  const year = range ? Number(range.to.slice(0,4)) : new Date().getFullYear();
  return {visit,year,window:range ?? 'recent',mode:'calendar'};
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
  const pages = !busy || request.mode==='append' ? result?.pages ?? [] : [];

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
        // A full-year selection already carries all the cells for the natural year.
        const grid = overview ? {...overview,detail} : request.mode==='calendar' ? value : undefined;
        setResult(previous=>({
          request,calendar:grid ?? previous?.calendar ?? value,
          pages:request.mode==='append' ? [...(previous?.pages ?? []),detail] : [detail],
        }));
      } catch (reason) {
        if (!current()) return;
        const denied = reason instanceof ApiError && [401,403,404].includes(reason.status);
        setResult(previous=>({
          ...(!denied && previous?.calendar ? {calendar:previous.calendar} : {}),
          request,error:describeError(reason),
          pages:!denied && request.mode==='append' ? previous?.pages ?? [] : [],
        }));
      }
    }
    // Let synchronous cleanup cancel a superseded selection before sending a device packet.
    queueMicrotask(()=>{ if (current()) void read(); });
    return ()=>{ active=false; };
  },[username,request]);

  const select = useCallback((slice: ActivitySlice, mode: Selection['mode']='period')=>{
    if (!calendar) return;
    const single = calendar.recentFrom && mode==='period' && 'from' in slice && slice.from===slice.to;
    const path = activityPath(visit.path,single ? undefined : activityRange(slice,calendar.today));
    navigate(path,{samePage:true});
    setSelection({visit:routeVisits.get(),window:slice,year:calendar.year,mode});
  },[calendar,visit.path]);

  function changeYear(value: string) {
    if (!calendar) return;
    const recent = value==='recent';
    const year = recent ? Number(calendar.today.slice(0,4)) : Number(value);
    const month = calendar.today.startsWith(year+'-') ? calendar.today.slice(0,7) : year+'-12';
    navigate(activityPath(visit.path,recent ? undefined : activityRange({month},calendar.today)),{samePage:true});
    setSelection({visit:routeVisits.get(),window:recent ? 'recent' : 'year',year,mode:'calendar'});
  }

  return {
    calendar,pages,select,changeYear,append:(slice: ActivitySlice)=>select(slice,'append'),
    busy,error:busy ? undefined : result.error,
    retry:()=>retry(n=>n+1),
  };
}
