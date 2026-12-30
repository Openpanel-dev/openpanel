import { useOverviewOptions } from '@/components/overview/useOverviewOptions';

export function usePageWindow() {
  const { range, interval, startDate, endDate } = useOverviewOptions();
  return { range, interval, startDate, endDate };
}
