'use client'

import dynamic from 'next/dynamic'

const ProgressChart = dynamic(() => import('./ProgressChart').then(m => m.ProgressChart), {
  ssr: false,
  loading: () => (
    <div className="min-h-[400px] bg-white dark:bg-gray-900 rounded-lg border border-gray-200 dark:border-gray-700 p-6" role="status">
      Loading progress chart…
    </div>
  ),
})
import { WorkoutSession } from '@/types/workout'

interface ClientProgressChartProps {
  year?: number
  sessions: WorkoutSession[]
  viewMode?: 'annual' | 'monthly' | 'custom'
  selectedMonth?: Date
  selectedMonths?: Date[]
  onMonthChange?: (months: Date[]) => void
  onViewModeChange?: (mode: 'annual' | 'monthly' | 'custom') => void
}

export function ClientProgressChart(props: ClientProgressChartProps) {
  return <ProgressChart {...props} />
}