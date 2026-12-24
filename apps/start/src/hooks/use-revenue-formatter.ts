import { useQuery } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { createContext, useCallback, useContext } from 'react';
import { useNumber } from './use-numer-formatter';
import { useTRPC } from '@/integrations/trpc/react';

/** For views outside a project route, such as the project cards. */
export const RevenueCurrencyContext = createContext<string | undefined>(
  undefined
);

/** The currency of the project on screen, whether signed in or on a share page. */
function useRevenueCurrency() {
  const trpc = useTRPC();
  const override = useContext(RevenueCurrencyContext);
  // Read from the leaf match so this also works in modals, which render
  // outside the route tree.
  const { projectId, shareId, routeId } = useRouterState({
    select: (state) => {
      const match = state.matches.at(-1);
      const params = (match?.params ?? {}) as {
        projectId?: string;
        shareId?: string;
      };
      return {
        projectId: params.projectId,
        shareId: params.shareId,
        routeId: String(match?.routeId ?? ''),
      };
    },
  });
  const input = { shareId: shareId ?? '' };

  const project = useQuery(
    trpc.project.getProjectWithClients.queryOptions(
      { projectId: projectId ?? '' },
      { enabled: !(override || shareId) && !!projectId }
    )
  );
  const overview = useQuery(
    trpc.share.overview.queryOptions(input, {
      enabled: !!shareId && routeId.startsWith('/share/overview'),
    })
  );
  const dashboard = useQuery(
    trpc.share.dashboard.queryOptions(input, {
      enabled: !!shareId && routeId.startsWith('/share/dashboard'),
    })
  );
  const report = useQuery(
    trpc.share.report.queryOptions(input, {
      enabled: !!shareId && routeId.startsWith('/share/report'),
    })
  );

  return (
    override ??
    project.data?.revenueCurrency ??
    overview.data?.project.revenueCurrency ??
    dashboard.data?.project.revenueCurrency ??
    report.data?.project.revenueCurrency ??
    'USD'
  );
}

/** Formats a stored revenue amount (hundredths) in the project's currency. */
export function useRevenueFormatter() {
  const number = useNumber();
  const currency = useRevenueCurrency();
  return useCallback(
    (amount: number, options?: { short?: boolean }) =>
      number.currency(amount / 100, { ...options, currency }),
    // `number` is rebuilt on every render but formats the same way
    [currency]
  );
}
