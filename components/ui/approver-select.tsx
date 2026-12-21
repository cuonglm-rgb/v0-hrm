"use client"

import * as React from "react"
import { X } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import type { EligibleApprover } from "@/lib/types/database"

const isCoarsePointer = () =>
  typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches

interface ApproverSelectProps {
  approvers: EligibleApprover[]
  selected: string[]
  onChange: (selected: string[]) => void
  loading?: boolean
  placeholder?: string
  disabled?: boolean
}

export function ApproverSelect({
  approvers,
  selected,
  onChange,
  loading = false,
  placeholder = "Tìm người duyệt...",
  disabled = false,
}: ApproverSelectProps) {
  const [open, setOpen] = React.useState(false)
  const [inputValue, setInputValue] = React.useState("")
  const inputRef = React.useRef<HTMLInputElement>(null)
  const containerRef = React.useRef<HTMLDivElement>(null)
  const listRef = React.useRef<HTMLDivElement>(null)

  const selectedApprovers = approvers.filter((a) => selected.includes(a.id))
  const availableApprovers = approvers.filter((a) => !selected.includes(a.id))

  // Filter by search
  const filteredApprovers = availableApprovers.filter((a) => {
    const search = inputValue.toLowerCase()
    return (
      a.full_name.toLowerCase().includes(search) ||
      (a.employee_code?.toLowerCase().includes(search) ?? false) ||
      (a.position_name?.toLowerCase().includes(search) ?? false) ||
      (a.department_name?.toLowerCase().includes(search) ?? false)
    )
  })

  const handleSelect = (approverId: string) => {
    onChange([...selected, approverId])
    setInputValue("")
    if (isCoarsePointer()) {
      // Điện thoại: chọn xong thì đóng danh sách và ẩn bàn phím, tránh màn hình nhảy liên tục.
      // Muốn thêm người thì chạm lại vào ô.
      setOpen(false)
      inputRef.current?.blur()
    } else {
      inputRef.current?.focus()
    }
  }

  const handleRemove = (approverId: string) => {
    onChange(selected.filter((id) => id !== approverId))
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Backspace" && inputValue === "" && selected.length > 0) {
      onChange(selected.slice(0, -1))
    }
  }

  // Close dropdown when clicking/tapping outside
  React.useEffect(() => {
    const handlePointerOutside = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener("pointerdown", handlePointerOutside)
    return () => document.removeEventListener("pointerdown", handlePointerOutside)
  }, [])

  // Khi danh sách vừa mở, cuộn nó vào tầm nhìn trong modal. Chỉ làm 1 lần lúc mở,
  // không chạy lại mỗi lần gõ phím (trước đây gây giật khi đang gõ trên điện thoại).
  React.useEffect(() => {
    if (!open) return
    const id = window.setTimeout(() => {
      listRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" })
    }, 50)
    return () => window.clearTimeout(id)
  }, [open])

  return (
    <div ref={containerRef} className="relative">
      <div
        className={cn(
          "flex min-h-10 w-full flex-wrap gap-1.5 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background",
          "focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2",
          disabled && "cursor-not-allowed opacity-50"
        )}
        onClick={() => {
          if (!disabled) {
            inputRef.current?.focus()
            setOpen(true)
          }
        }}
      >
        {selectedApprovers.map((approver) => (
          <Badge key={approver.id} variant="secondary" className="gap-1 pr-1">
            <span className="max-w-[150px] truncate">{approver.full_name}</span>
            {approver.position_name && (
              <span className="text-xs text-muted-foreground">({approver.position_name})</span>
            )}
            <button
              type="button"
              aria-label={`Bỏ ${approver.full_name}`}
              className="ml-0.5 -my-1 -mr-1 rounded-full p-1.5 outline-none ring-offset-background focus:ring-2 focus:ring-ring focus:ring-offset-2"
              onClick={(e) => {
                e.stopPropagation()
                handleRemove(approver.id)
              }}
              disabled={disabled}
            >
              <X className="h-3 w-3 text-muted-foreground hover:text-foreground" />
            </button>
          </Badge>
        ))}
        <input
          ref={inputRef}
          value={inputValue}
          onChange={(e) => {
            setInputValue(e.target.value)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={handleKeyDown}
          placeholder={selected.length === 0 ? placeholder : ""}
          // text-base trên điện thoại: chữ < 16px làm Safari iOS tự zoom cả trang khi chạm vào ô
          className="flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground min-w-[120px] md:text-sm"
          disabled={disabled}
        />
      </div>

      {/* In-flow dropdown: lives inside the modal's own scroll area so it is
          never clipped and scrolls normally on desktop and touch devices. */}
      {open && !disabled && (
        <div
          ref={listRef}
          className="mt-1 rounded-md border bg-popover shadow-md"
        >
          {loading ? (
            <div className="p-4 text-center text-sm text-muted-foreground">
              Đang tải...
            </div>
          ) : filteredApprovers.length === 0 ? (
            <div className="p-4 text-center text-sm text-muted-foreground">
              {inputValue ? "Không tìm thấy người duyệt" : "Không có người duyệt khả dụng"}
            </div>
          ) : (
            <div className="max-h-[240px] overflow-y-auto overscroll-contain p-1">
              <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">
                Gợi ý
              </div>
              {filteredApprovers.map((approver) => (
                <div
                  key={approver.id}
                  className="flex cursor-pointer items-center gap-3 rounded-sm px-2 py-2 hover:bg-accent active:bg-accent"
                  onClick={() => handleSelect(approver.id)}
                >
                  <div className="flex h-8 w-8 items-center justify-center rounded-full bg-primary/10 text-xs font-medium text-primary">
                    {approver.full_name.split(" ").map(n => n[0]).join("").slice(0, 2).toUpperCase()}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-sm truncate">{approver.full_name}</div>
                    <div className="text-xs text-muted-foreground truncate">
                      {[approver.position_name, approver.department_name].filter(Boolean).join(" • ")}
                    </div>
                  </div>
                  {approver.position_level > 0 && (
                    <Badge variant="outline" className="text-xs shrink-0">
                      Lv.{approver.position_level}
                    </Badge>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
