import { useState } from 'react';
import { useOverviewOptions } from '@/components/overview/useOverviewOptions';

export function usePageWindow() {
  const { range, interval, startDate, endDate } = useOverviewOptions();
  return { range, interval, startDate, endDate };
}

export function useWindowPageIndex(dates: ReturnType<typeof usePageWindow>) {
  const [previous, setPrevious] = useState(dates);
  const [page, setPage] = useState(0);

  if (
    previous.range !== dates.range ||
    previous.startDate !== dates.startDate ||
    previous.endDate !== dates.endDate
  ) {
    setPrevious(dates);
    setPage(0);
  }

  return [page, setPage] as const;
}
