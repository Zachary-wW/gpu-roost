import { defineCheck } from 'orca/testing'
import { sample } from './sample'
export default defineCheck({
  firstRun: { requests: { 'fleet.list': { rows: [], aliases: [] } } },
  saved: { theme: 'dark', requests: { 'fleet.list': sample } },
  light: { theme: 'light', requests: { 'fleet.list': sample } },
})
