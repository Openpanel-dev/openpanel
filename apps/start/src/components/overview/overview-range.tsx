import { useOverviewOptions } from '@/components/overview/useOverviewOptions';
import { TimeWindowPicker } from '@/components/time-window-picker';

interface OverviewRangeProps {
  onWindowChange?: () => void;
}

export function OverviewRange({ onWindowChange }: OverviewRangeProps) {
  const {
    range,
    setRange,
    setStartDate,
    setEndDate,
    endDate,
    startDate,
    interval,
    setInterval,
  } = useOverviewOptions();

  return (
    <TimeWindowPicker
      endDate={endDate}
      interval={interval}
      onChange={setRange}
      onEndDateChange={setEndDate}
      onIntervalChange={setInterval}
      onStartDateChange={setStartDate}
      onWindowChange={onWindowChange}
      startDate={startDate}
      value={range}
    />
  );
}
