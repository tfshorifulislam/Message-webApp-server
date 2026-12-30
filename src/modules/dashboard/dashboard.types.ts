export interface DashboardInsights {
  views: number;
  newFollowers: number;
  periodStart: string;
  periodEnd: string;
  verified: boolean;
}

export interface DashboardPeriod {
  from: Date;
  to: Date;
}
