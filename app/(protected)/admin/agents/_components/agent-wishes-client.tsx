"use client"

import { useCallback, useEffect, useState } from "react"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { useToast } from "@/components/ui/use-toast"
import {
  getAgentWishes,
  updateAgentWish,
  type AgentWishRow,
} from "@/actions/admin/agent-wishes.actions"
import { formatDate } from "@/lib/date-utils"
import { meridianPortalClassName } from "@/lib/meridian/fonts"

type Status = AgentWishRow["status"]
type Filter = Status | "all"

const STATUSES: { value: Status; label: string }[] = [
  { value: "new", label: "New" },
  { value: "planned", label: "Planned" },
  { value: "done", label: "Done" },
  { value: "declined", label: "Declined" },
]
const FILTERS: { value: Filter; label: string }[] = [
  { value: "all", label: "All wishes" },
  ...STATUSES,
]

function StatusSelect<T extends string>({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string
  value: T
  options: { value: T; label: string }[]
  disabled?: boolean
  onChange: (value: T) => void
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => onChange(next as T)}
      disabled={disabled}
    >
      <SelectTrigger className="w-[130px] h-8 text-sm" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent className={meridianPortalClassName}>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function WishRow({
  wish,
  onSave,
}: {
  wish: AgentWishRow
  onSave: (status: Status, adminNotes: string) => Promise<void>
}) {
  const [notes, setNotes] = useState(wish.adminNotes ?? "")
  const [saving, setSaving] = useState(false)

  const save = async (status: Status) => {
    setSaving(true)
    try {
      await onSave(status, notes)
    } finally {
      setSaving(false)
    }
  }

  return (
    <TableRow>
      <TableCell className="align-top text-sm">
        <p className="whitespace-pre-wrap break-words">{wish.wish}</p>
        {wish.alreadyPossible && (
          <Badge variant="secondary" className="mt-1 text-xs">
            Already possible
          </Badge>
        )}
        {wish.agentNote && (
          <p className="mt-1 text-xs text-muted-foreground">{wish.agentNote}</p>
        )}
      </TableCell>
      <TableCell className="align-top text-sm">{wish.userId}</TableCell>
      <TableCell className="align-top text-sm text-muted-foreground">
        {formatDate(wish.createdAt, true)}
      </TableCell>
      <TableCell className="align-top">
        <StatusSelect
          label="Status"
          value={wish.status}
          options={STATUSES}
          disabled={saving}
          onChange={(status) => void save(status)}
        />
      </TableCell>
      <TableCell className="align-top">
        <div className="flex gap-2">
          <Input
            aria-label="Notes"
            className="h-8 min-w-[160px] text-sm"
            maxLength={4000}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={saving || notes.trim() === (wish.adminNotes ?? "")}
            onClick={() => void save(wish.status)}
          >
            Save
          </Button>
        </div>
      </TableCell>
    </TableRow>
  )
}

export function AgentWishesClient() {
  const { toast } = useToast()
  const [filter, setFilter] = useState<Filter>("all")
  const [wishes, setWishes] = useState<AgentWishRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    getAgentWishes(filter === "all" ? undefined : filter)
      .then((result) => {
        if (cancelled) return
        if (result.isSuccess) setWishes(result.data)
        else setError(result.message)
      })
      .catch(() => {
        if (!cancelled) setError("The wishes could not be loaded.")
      })
    return () => {
      cancelled = true
    }
  }, [filter])

  const changeFilter = (next: Filter) => {
    setWishes(null)
    setError(null)
    setFilter(next)
  }

  const save = useCallback(
    async (id: number, status: Status, adminNotes: string) => {
      const result = await updateAgentWish({ id, status, adminNotes }).catch(
        () => null
      )
      if (!result?.isSuccess) {
        toast({
          variant: "destructive",
          title: "The wish was not updated",
          description: result?.message ?? "Please try again.",
        })
        return
      }
      setWishes((current) =>
        (current ?? []).map((wish) =>
          wish.id === id
            ? { ...wish, status, adminNotes: adminNotes.trim() || null }
            : wish
        )
      )
    },
    [toast]
  )

  // A wish whose status was just changed leaves the list it no longer fits.
  const shown = (wishes ?? []).filter(
    (wish) => filter === "all" || wish.status === filter
  )

  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
        <div>
          <CardTitle className="text-base">Wishes</CardTitle>
          <CardDescription>
            What staff told the agent they wish it could do, with /wish in
            Google Chat.
          </CardDescription>
        </div>
        <StatusSelect
          label="Show"
          value={filter}
          options={FILTERS}
          onChange={changeFilter}
        />
      </CardHeader>
      <CardContent>
        {error && <p className="text-sm text-destructive">{error}</p>}
        {!error && !wishes && <Skeleton className="h-48 w-full" />}
        {!error && wishes && shown.length === 0 && (
          <p className="py-12 text-center text-muted-foreground">
            No wishes here yet
          </p>
        )}
        {shown.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="min-w-[280px]">Wish</TableHead>
                <TableHead>From</TableHead>
                <TableHead>When</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Notes</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((wish) => (
                <WishRow
                  key={wish.id}
                  wish={wish}
                  onSave={(status, notes) => save(wish.id, status, notes)}
                />
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  )
}
