"use client"

import { useState, useRef, useMemo, useEffect } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { TimeInput } from "@/components/ui/time-input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { ApproverSelect } from "@/components/ui/approver-select"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { createEmployeeRequest, updateEmployeeRequest, cancelEmployeeRequest, getEligibleApprovers, getRequestAssignedApprovers, listRequestTypeApprovers, getRequestEditPolicy } from "@/lib/actions/request-type-actions"
import { uploadRequestAttachment } from "@/lib/actions/upload-actions"
import type { RequestType, EmployeeRequestWithRelations, EligibleApprover, CustomField, WorkShift } from "@/lib/types/database"
import { usesLeaveSession, getLeaveSessionTimes, detectLeaveSession, isMultiDayRange, LEAVE_SESSIONS, getLeaveSessionLabel, type LeaveSession } from "@/lib/utils/leave-session-utils"
import { formatDateVN, calculateDays, calculateLeaveDays } from "@/lib/utils/date-utils"
import { validateTimeSlot, validateNoOverlap, addTimeSlot, removeTimeSlot, getTimeSlotsWithFallback, formatTimeSlots } from "@/lib/utils/time-slot-utils"
import { isMakeupRequestType, LINKED_DEFICIT_DATE_KEY, LINKED_DEFICIT_LINKS_KEY, getMakeupDeficitLinks, type MakeupDeficitLink } from "@/lib/utils/makeup-utils"
import { Plus, X, Calendar, FileText, Paperclip, Upload, Loader2, Filter, Search, Users, Edit, Clock, User, CheckCircle, XCircle, AlertCircle } from "lucide-react"
import { usePagination } from "@/hooks/use-pagination"
import { DataPagination } from "@/components/shared/data-pagination"

// Điện thoại: modal neo sát mép trên và tự cuộn bên trong. Modal căn giữa không giới hạn chiều cao
// sẽ tràn khỏi màn hình khi bật bàn phím / mở danh sách người duyệt (không cuộn tới nút Gửi được),
// và nhảy lên xuống mỗi khi nội dung đổi chiều cao.
const MOBILE_FRIENDLY_DIALOG =
  "max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain top-4 translate-y-0 sm:top-[50%] sm:translate-y-[-50%]"

interface LeaveRequestPanelProps {
  requestTypes: RequestType[]
  employeeRequests: EmployeeRequestWithRelations[]
  employeeShift?: WorkShift | null
}

// Unified request type for combined list
interface UnifiedRequest {
  id: string
  typeName: string
  typeCode: string
  fromDate: string | null
  toDate: string | null
  time: string | null
  reason: string | null
  status: string
  attachmentUrl: string | null
  createdAt: string
  originalData: EmployeeRequestWithRelations
}

export function LeaveRequestPanel({ requestTypes, employeeRequests, employeeShift = null }: LeaveRequestPanelProps) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedType, setSelectedType] = useState<RequestType | null>(null)
  const [attachmentUrl, setAttachmentUrl] = useState<string | null>(null)
  const [attachmentName, setAttachmentName] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  
  // Custom field images
  const [customFieldImages, setCustomFieldImages] = useState<Record<string, { url: string; name: string }>>({})
  const [uploadingFieldId, setUploadingFieldId] = useState<string | null>(null)
  const customFieldInputRefs = useRef<Record<string, HTMLInputElement | null>>({})
  
  // Multi time slots
  const [timeSlots, setTimeSlots] = useState<{ from_time: string; to_time: string }[]>([{ from_time: "", to_time: "" }])

  // Khoảng ngày (Từ ngày / Đến ngày) và buổi nghỉ cho phiếu nghỉ phép năm
  const [rangeFrom, setRangeFrom] = useState("")
  const [rangeTo, setRangeTo] = useState("")
  const [leaveSession, setLeaveSession] = useState<LeaveSession>("full")

  // Full-day makeup: nhiều ngày thiếu công + amount (0.5 / 1)
  const [deficitLinks, setDeficitLinks] = useState<MakeupDeficitLink[]>([{ deficit_date: "", amount: 0.5 }])

  // Edit mode
  const [editingRequest, setEditingRequest] = useState<UnifiedRequest | null>(null)
  const [editPolicy, setEditPolicy] = useState<{ canEdit: boolean; onlyCustomFields: boolean; editableCustomFieldIds: string[] } | null>(null)

  // Detail view mode
  const [viewingRequest, setViewingRequest] = useState<UnifiedRequest | null>(null)
  const [viewDialogOpen, setViewDialogOpen] = useState(false)
  const [assignedApprovers, setAssignedApprovers] = useState<Array<{
    id: string
    approver_id: string
    status: string
    display_order: number
    auto_approved?: boolean
    approver?: { id: string; full_name: string; employee_code: string } | null
  }>>([])
  const [loadingDetail, setLoadingDetail] = useState(false)

  // Người duyệt
  const [eligibleApprovers, setEligibleApprovers] = useState<EligibleApprover[]>([])
  const [selectedApprovers, setSelectedApprovers] = useState<string[]>([])
  const [loadingApprovers, setLoadingApprovers] = useState(false)

  // Cấu hình bước duyệt theo loại phiếu (approval_mode = "all")
  const [approverStepsMeta, setApproverStepsMeta] = useState<
    { id: string; positionName: string; positionLevel: number }[]
  >([])
  // Mỗi phần tử trong mảng là 1 bước, chứa danh sách id người duyệt đã chọn cho bước đó
  const [stepSelectedApprovers, setStepSelectedApprovers] = useState<string[][]>([])

  // Filter states
  const [filterType, setFilterType] = useState<string>("all")
  const [filterStatus, setFilterStatus] = useState<string>("all")
  const [filterFromDate, setFilterFromDate] = useState<string>("")
  const [filterToDate, setFilterToDate] = useState<string>("")
  const [searchText, setSearchText] = useState<string>("")

  // Init deficit links khi mở form full_day_makeup (tạo mới hoặc sửa)
  useEffect(() => {
    if (selectedType?.code === "full_day_makeup") {
      const links = editingRequest?.originalData?.custom_data
        ? getMakeupDeficitLinks(editingRequest.originalData.custom_data as Record<string, unknown>)
        : []
      setDeficitLinks(links.length > 0 ? links : [{ deficit_date: "", amount: 0.5 }])
    }
  }, [selectedType?.code, editingRequest?.id, editingRequest?.originalData?.custom_data])

  // Load danh sách người duyệt khi chọn loại phiếu
  const selectedTypeId = selectedType?.id
  useEffect(() => {
    if (selectedTypeId) {
      let cancelled = false
      setLoadingApprovers(true)
      setSelectedApprovers([])
      setEligibleApprovers([])
      
      getEligibleApprovers(selectedTypeId)
        .then(approvers => {
          if (!cancelled) {
            setEligibleApprovers(approvers)
          }
        })
        .finally(() => {
          if (!cancelled) {
            setLoadingApprovers(false)
          }
        })
      
      return () => {
        cancelled = true
      }
    } else {
      setEligibleApprovers([])
      setSelectedApprovers([])
    }
  }, [selectedTypeId])

  // Load cấu hình bước duyệt (request_type_approvers) khi loại phiếu dùng approval_mode = "all"
  useEffect(() => {
    if (!selectedTypeId || selectedType?.approval_mode !== "all") {
      setApproverStepsMeta([])
      setStepSelectedApprovers([])
      return
    }

    let cancelled = false
    setApproverStepsMeta([])
    setStepSelectedApprovers([])

    listRequestTypeApprovers(selectedTypeId)
      .then((rows) => {
        if (cancelled || !rows) return
        const sorted = rows
          .filter((r: any) => r.approver_position_id && r.position)
          .sort((a: any, b: any) => (a.display_order ?? 0) - (b.display_order ?? 0))

        const meta = sorted.map((r: any) => ({
          id: r.id as string,
          positionName: (r.position as any)?.name as string,
          positionLevel: (r.position as any)?.level as number,
        }))

        setApproverStepsMeta(meta)
        setStepSelectedApprovers(new Array(meta.length).fill([]))
      })
      .catch((err) => {
        console.error("Error loading request type approver steps:", err)
        setApproverStepsMeta([])
        setStepSelectedApprovers([])
      })

    return () => {
      cancelled = true
    }
  }, [selectedTypeId, selectedType?.approval_mode])

  // Reset timeSlots khi đổi loại phiếu
  useEffect(() => {
    setTimeSlots([{ from_time: "", to_time: "" }])
  }, [selectedTypeId])

  // Khởi tạo khoảng ngày + buổi nghỉ khi mở form (tạo mới hoặc sửa phiếu)
  useEffect(() => {
    const o = editingRequest?.originalData
    const from = o?.from_date || ""
    const to = o?.to_date || ""
    setRangeFrom(from)
    setRangeTo(to)
    setLeaveSession(o ? detectLeaveSession(employeeShift, from, to, o.from_time, o.to_time) : "full")
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTypeId, editingRequest?.id])

  const isLeaveSessionType = usesLeaveSession(selectedType?.code)
  const isMultiDay = isMultiDayRange(rangeFrom, rangeTo)
  useEffect(() => {
    if (isMultiDay) setLeaveSession("full")
  }, [isMultiDay])
  const effectiveLeaveSession: LeaveSession = isMultiDay ? "full" : leaveSession
  const leaveSessionTimes = isLeaveSessionType && rangeFrom
    ? getLeaveSessionTimes(employeeShift, effectiveLeaveSession, rangeFrom, rangeTo || rangeFrom)
    : null

  // Normalize all requests
  const allRequests = useMemo<UnifiedRequest[]>(() => {
    return employeeRequests.map((r) => ({
      id: r.id,
      typeName: r.request_type?.name || "N/A",
      typeCode: r.request_type?.code || "",
      fromDate: r.from_date || r.request_date,
      toDate: r.to_date,
      time: r.request_time || (() => {
        const slots = getTimeSlotsWithFallback(r.time_slots, r.from_time, r.to_time)
        return slots.length > 0 ? formatTimeSlots(slots) : null
      })(),
      reason: r.reason,
      status: r.status,
      attachmentUrl: r.attachment_url,
      createdAt: r.created_at,
      originalData: r,
    })).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    )
  }, [employeeRequests])

  // Get unique type options for filter
  const typeOptions = useMemo(() => {
    const types = new Map<string, string>()
    allRequests.forEach((r) => {
      if (!types.has(r.typeCode)) {
        types.set(r.typeCode, r.typeName)
      }
    })
    return Array.from(types.entries())
  }, [allRequests])

  // Apply filters
  const filteredRequests = useMemo(() => {
    return allRequests.filter((r) => {
      // Filter by type
      if (filterType !== "all" && r.typeCode !== filterType) return false

      // Filter by status
      if (filterStatus !== "all" && r.status !== filterStatus) return false

      // Filter by date range
      if (filterFromDate && r.fromDate && r.fromDate < filterFromDate) return false
      if (filterToDate && r.fromDate && r.fromDate > filterToDate) return false

      // Search by reason
      if (searchText && r.reason && !r.reason.toLowerCase().includes(searchText.toLowerCase())) {
        if (!r.typeName.toLowerCase().includes(searchText.toLowerCase())) {
          return false
        }
      }

      return true
    })
  }, [allRequests, filterType, filterStatus, filterFromDate, filterToDate, searchText])

  const {
    paginatedData: paginatedRequests,
    currentPage,
    totalPages,
    pageSize,
    totalItems: totalFiltered,
    setPage,
    setPageSize,
  } = usePagination(filteredRequests, 50)

  useEffect(() => {
    setPage(1)
  }, [filterType, filterStatus, filterFromDate, filterToDate, searchText, setPage])

  // Chính sách chỉnh sửa: sau bước 1 chỉ được sửa trường tùy chỉnh (editable_while_approving)
  useEffect(() => {
    if (open && editingRequest) {
      getRequestEditPolicy(editingRequest.id).then(setEditPolicy)
    } else if (!open) {
      setEditPolicy(null)
    }
  }, [open, editingRequest?.id])

  // Stats
  const stats = useMemo(() => ({
    total: allRequests.length,
    pending: allRequests.filter((r) => r.status === "pending").length,
    approved: allRequests.filter((r) => r.status === "approved").length,
    rejected: allRequests.filter((r) => r.status === "rejected").length,
  }), [allRequests])

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return

    if (file.size > 5 * 1024 * 1024) {
      setError("File không được vượt quá 5MB")
      return
    }

    setUploading(true)
    setError(null)

    const formData = new FormData()
    formData.append("file", file)

    const result = await uploadRequestAttachment(formData)

    if (result.success && result.url) {
      setAttachmentUrl(result.url)
      setAttachmentName(file.name)
    } else {
      setError(result.error || "Không thể upload file")
    }
    setUploading(false)
  }

  const handleRemoveAttachment = () => {
    setAttachmentUrl(null)
    setAttachmentName(null)
    if (fileInputRef.current) {
      fileInputRef.current.value = ""
    }
  }

  const handleCustomFieldImageUpload = async (fieldId: string, e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return

    if (file.size > 5 * 1024 * 1024) {
      setError("File không được vượt quá 5MB")
      return
    }

    if (!file.type.startsWith("image/")) {
      setError("Vui lòng chọn file hình ảnh")
      return
    }

    setUploadingFieldId(fieldId)
    setError(null)

    const formData = new FormData()
    formData.append("file", file)

    const result = await uploadRequestAttachment(formData)

    if (result.success && result.url) {
      setCustomFieldImages(prev => ({
        ...prev,
        [fieldId]: { url: result.url!, name: file.name }
      }))
    } else {
      setError(result.error || "Không thể upload hình ảnh")
    }
    setUploadingFieldId(null)
  }

  const handleRemoveCustomFieldImage = (fieldId: string) => {
    setCustomFieldImages(prev => {
      const newImages = { ...prev }
      delete newImages[fieldId]
      return newImages
    })
    const inputRef = customFieldInputRefs.current[fieldId]
    if (inputRef) {
      inputRef.value = ""
    }
  }

  const handleSubmitRequest = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!selectedType) return

    setLoading(true)
    setError(null)

    const formData = new FormData(e.currentTarget)

    // Sau bước 1 duyệt: chỉ gửi custom_data (chỉ trường được cấu hình editable_while_approving)
    if (editingRequest && editPolicy?.onlyCustomFields && editPolicy.editableCustomFieldIds.length > 0) {
      const customData: Record<string, string> = {}
      for (const field of selectedType.custom_fields ?? []) {
        if (!editPolicy.editableCustomFieldIds.includes(field.id)) continue
        if (field.type === "image") {
          const imageData = customFieldImages[field.id]
          if (imageData?.url) customData[field.id] = imageData.url
        } else {
          const value = formData.get(`custom_${field.id}`) as string
          if (value) customData[field.id] = value
        }
      }
      const result = await updateEmployeeRequest(editingRequest.id, { custom_data: customData })
      setLoading(false)
      if (!result.success) setError(result.error ?? "Không thể cập nhật")
      else {
        setOpen(false)
        setEditingRequest(null)
        setEditPolicy(null)
        setCustomFieldImages({})
      }
      return
    }

    // Validate multi time slots nếu loại phiếu hỗ trợ
    if (selectedType.allows_multiple_time_slots) {
      const filledSlots = timeSlots.filter(s => s.from_time || s.to_time)
      
      // Kiểm tra ít nhất 1 slot có đầy đủ from_time và to_time
      const completeSlots = timeSlots.filter(s => s.from_time && s.to_time)
      if (completeSlots.length === 0) {
        setError("Vui lòng nhập đầy đủ giờ bắt đầu và kết thúc cho ít nhất 1 khung giờ")
        setLoading(false)
        return
      }

      // Kiểm tra slot có from_time hoặc to_time trống (nhập dở)
      for (const slot of filledSlots) {
        if (!slot.from_time || !slot.to_time) {
          setError("Vui lòng nhập đầy đủ giờ bắt đầu và kết thúc")
          setLoading(false)
          return
        }
      }

      // Lấy thông tin ngày để validate
      const fromDate = selectedType.requires_date_range ? formData.get("from_date") as string : 
                       selectedType.requires_single_date ? formData.get("request_date") as string : undefined
      const toDate = selectedType.requires_date_range ? formData.get("to_date") as string : fromDate

      // Validate từng slot: from < to (trừ khi từ 2 ngày trở lên)
      for (const slot of completeSlots) {
        const result = validateTimeSlot(slot.from_time, slot.to_time, fromDate, toDate)
        if (!result.valid) {
          setError(result.error || "Khung giờ không hợp lệ")
          setLoading(false)
          return
        }
      }

      // Validate không chồng chéo
      if (completeSlots.length > 1) {
        const overlapResult = validateNoOverlap(completeSlots)
        if (!overlapResult.valid) {
          setError(overlapResult.error || "Các khung giờ không được chồng chéo")
          setLoading(false)
          return
        }
      }
    } else if (selectedType.requires_time_range) {
      // Single-slot: validate from_time < to_time khi cùng ngày
      const fromTime = formData.get("from_time") as string
      const toTime = formData.get("to_time") as string
      if (fromTime && toTime) {
        const fromDate = selectedType.requires_date_range ? formData.get("from_date") as string :
                         selectedType.requires_single_date ? formData.get("request_date") as string : undefined
        const toDate = selectedType.requires_date_range ? formData.get("to_date") as string : fromDate
        const result = validateTimeSlot(fromTime, toTime, fromDate, toDate)
        if (!result.valid) {
          setError(result.error || "Giờ bắt đầu phải trước giờ kết thúc")
          setLoading(false)
          return
        }
      }
    }

    // Thu thập custom_data từ custom fields
    let customData: Record<string, string> | undefined = undefined
    if (selectedType.custom_fields && selectedType.custom_fields.length > 0) {
      customData = {}
      for (const field of selectedType.custom_fields) {
        if (field.type === "image") {
          const imageData = customFieldImages[field.id]
          if (imageData?.url) {
            customData[field.id] = imageData.url
          }
        } else {
          const value = formData.get(`custom_${field.id}`) as string
          if (value) {
            customData[field.id] = value
          }
        }
      }
      if (Object.keys(customData).length === 0) {
        customData = undefined
      }
    }

    // Thu thập deficit cho phiếu làm bù
    if (isMakeupRequestType(selectedType.code)) {
      if (!customData) customData = {}
      if (selectedType.code === "full_day_makeup") {
        const links = deficitLinks.filter((l) => l.deficit_date)
        if (links.length === 0) {
          setError("Vui lòng chọn ít nhất một ngày thiếu công gốc")
          setLoading(false)
          return
        }
        const total = links.reduce((s, l) => s + l.amount, 0)
        if (total > 1) {
          setError("Tổng số ngày bù không được vượt quá 1 ngày")
          setLoading(false)
          return
        }
        ;(customData as Record<string, unknown>)[LINKED_DEFICIT_LINKS_KEY] = links
      } else if (selectedType.code === "late_early_makeup") {
        // Lấy ngày thiếu công gốc từ form
        const linkedDeficitDate = formData.get("linked_deficit_date") as string
        if (!linkedDeficitDate) {
          setError("Vui lòng chọn ngày thiếu công gốc")
          setLoading(false)
          return
        }
        customData[LINKED_DEFICIT_DATE_KEY] = linkedDeficitDate
      }
    }

    // Chuẩn bị time_slots cho multi-slot
    const validTimeSlots = selectedType.allows_multiple_time_slots
      ? timeSlots.filter(s => s.from_time && s.to_time)
      : undefined
    
    // Chuẩn bị danh sách người duyệt theo chế độ
    let assignedApproverIds: string[] | undefined
    let assignedApproversWithOrder: { approver_id: string; display_order: number }[] | undefined
    if (selectedType.approval_mode === "all" && approverStepsMeta.length > 0) {
      // Mỗi bước phải chọn ít nhất 1 người
      const allStepsValid = stepSelectedApprovers.length === approverStepsMeta.length &&
        stepSelectedApprovers.every((stepIds) => stepIds && stepIds.length > 0)

      if (!allStepsValid) {
        setError("Vui lòng chọn ít nhất 1 người duyệt cho mỗi bước")
        setLoading(false)
        return
      }

      const records: { approver_id: string; display_order: number }[] = []
      stepSelectedApprovers.forEach((stepIds, index) => {
        const displayOrder = index + 1
        stepIds.forEach((id) => {
          records.push({ approver_id: id, display_order: displayOrder })
        })
      })

      assignedApproversWithOrder = records
      assignedApproverIds = undefined
    } else {
      assignedApproverIds = selectedApprovers.length > 0 ? selectedApprovers : undefined
    }

    const requestData = {
      from_date: selectedType.requires_date_range ? formData.get("from_date") as string : undefined,
      to_date: selectedType.requires_date_range ? formData.get("to_date") as string : undefined,
      request_date: selectedType.requires_single_date ? formData.get("request_date") as string : undefined,
      request_time: selectedType.requires_time ? formData.get("request_time") as string : undefined,
      from_time: (selectedType.requires_time_range && !selectedType.allows_multiple_time_slots) ? formData.get("from_time") as string : undefined,
      to_time: (selectedType.requires_time_range && !selectedType.allows_multiple_time_slots) ? formData.get("to_time") as string : undefined,
      reason: formData.get("reason") as string,
      attachment_url: attachmentUrl || undefined,
      assigned_approver_ids: assignedApproverIds,
      assigned_approvers_with_order: assignedApproversWithOrder,
      custom_data: customData,
      time_slots: validTimeSlots,
    }
    
    let result
    if (editingRequest) {
      // Update existing request
      result = await updateEmployeeRequest(editingRequest.id, requestData)
    } else {
      // Create new request
      result = await createEmployeeRequest({
        request_type_id: selectedType.id,
        ...requestData,
      })
    }

    if (!result.success) {
      setError(result.error || (editingRequest ? "Không thể cập nhật phiếu" : "Không thể tạo phiếu"))
    } else {
      setOpen(false)
      setSelectedType(null)
      setAttachmentUrl(null)
      setAttachmentName(null)
      setSelectedApprovers([])
      setEligibleApprovers([])
      setEditingRequest(null)
      setCustomFieldImages({})
      setTimeSlots([{ from_time: "", to_time: "" }])
      setDeficitLinks([{ deficit_date: "", amount: 0.5 }])
    }
    setLoading(false)
  }

  const handleEdit = (request: UnifiedRequest) => {
    setEditingRequest(request)
    const requestType = requestTypes.find(rt => rt.id === request.originalData.request_type_id)
    if (requestType) {
      setSelectedType(requestType)
      // Load time slots for editing
      if (requestType.allows_multiple_time_slots) {
        const slots = getTimeSlotsWithFallback(
          request.originalData.time_slots,
          request.originalData.from_time,
          request.originalData.to_time
        )
        setTimeSlots(slots.length > 0 ? slots : [{ from_time: "", to_time: "" }])
      } else {
        setTimeSlots([{ from_time: "", to_time: "" }])
      }
      setAttachmentUrl(request.attachmentUrl)
      setAttachmentName(request.attachmentUrl ? "File đính kèm" : null)
      setOpen(true)
    }
  }

  const handleViewDetail = async (request: UnifiedRequest) => {
    setViewingRequest(request)
    setViewDialogOpen(true)
    setLoadingDetail(true)
    
    try {
      const approvers = await getRequestAssignedApprovers(request.id)
      setAssignedApprovers(approvers)
    } catch (error) {
      console.error("Error loading approvers:", error)
      setAssignedApprovers([])
    } finally {
      setLoadingDetail(false)
    }
  }

  const getApproverStatusIcon = (status: string, autoApproved?: boolean) => {
    switch (status) {
      case "approved":
        return autoApproved
          ? <CheckCircle className="h-4 w-4 text-muted-foreground" />
          : <CheckCircle className="h-4 w-4 text-green-600" />
      case "rejected":
        return <XCircle className="h-4 w-4 text-red-600" />
      default:
        return <AlertCircle className="h-4 w-4 text-yellow-600" />
    }
  }

  const getApproverStatusText = (status: string, autoApproved?: boolean) => {
    switch (status) {
      case "approved":
        return autoApproved ? "Tự động duyệt" : "Đã duyệt"
      case "rejected":
        return "Từ chối"
      default:
        return "Chờ duyệt"
    }
  }

  const handleCancel = async (request: UnifiedRequest) => {
    if (!confirm("Bạn có chắc muốn hủy phiếu này?")) return
    await cancelEmployeeRequest(request.id)
  }

  const getStatusBadge = (status: string) => {
    switch (status) {
      case "approved":
        return <Badge className="bg-green-100 text-green-800 hover:bg-green-100">Đã duyệt</Badge>
      case "rejected":
        return <Badge className="bg-red-100 text-red-800 hover:bg-red-100">Từ chối</Badge>
      case "cancelled":
        return <Badge className="bg-orange-100 text-orange-800 hover:bg-orange-100">Đã hủy</Badge>
      default:
        return <Badge className="bg-yellow-100 text-yellow-800 hover:bg-yellow-100">Chờ duyệt</Badge>
    }
  }

  const clearFilters = () => {
    setFilterType("all")
    setFilterStatus("all")
    setFilterFromDate("")
    setFilterToDate("")
    setSearchText("")
  }

  const hasActiveFilters = filterType !== "all" || filterStatus !== "all" || filterFromDate || filterToDate || searchText

  return (
    <div className="space-y-6">
      {/* Thống kê */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <Card>
          <CardContent className="pt-6">
            <div className="flex items-center gap-2">
              <FileText className="h-4 w-4 text-muted-foreground" />
              <span className="text-sm text-muted-foreground">Tổng phiếu</span>
            </div>
            <p className="text-2xl font-bold mt-1">{stats.total}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-6">
            <div className="flex items-center gap-2">
              <div className="h-3 w-3 rounded-full bg-yellow-400" />
              <span className="text-sm text-muted-foreground">Chờ duyệt</span>
            </div>
            <p className="text-2xl font-bold mt-1">{stats.pending}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-6">
            <div className="flex items-center gap-2">
              <div className="h-3 w-3 rounded-full bg-green-400" />
              <span className="text-sm text-muted-foreground">Đã duyệt</span>
            </div>
            <p className="text-2xl font-bold mt-1">{stats.approved}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-6">
            <div className="flex items-center gap-2">
              <div className="h-3 w-3 rounded-full bg-red-400" />
              <span className="text-sm text-muted-foreground">Từ chối</span>
            </div>
            <p className="text-2xl font-bold mt-1">{stats.rejected}</p>
          </CardContent>
        </Card>
      </div>

      {/* Nút tạo phiếu */}
      <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) { setSelectedType(null); setError(null); setAttachmentUrl(null); setAttachmentName(null); setSelectedApprovers([]); setEligibleApprovers([]); setEditingRequest(null); setEditPolicy(null); setCustomFieldImages({}); setTimeSlots([{ from_time: "", to_time: "" }]) } }}>
        <DialogTrigger asChild>
          <Button className="gap-2">
            <Plus className="h-4 w-4" />
            Tạo phiếu mới
          </Button>
        </DialogTrigger>
        <DialogContent className={MOBILE_FRIENDLY_DIALOG}>
          {!selectedType ? (
            <>
              <DialogHeader>
                <DialogTitle>Chọn loại phiếu</DialogTitle>
                <DialogDescription>Chọn loại phiếu bạn muốn tạo</DialogDescription>
              </DialogHeader>
              <div className="grid gap-2 py-4 max-h-[400px] overflow-y-auto">
                {requestTypes.length === 0 ? (
                  <p className="text-center text-muted-foreground py-4">
                    Chưa có loại phiếu nào được cấu hình
                  </p>
                ) : (
                  requestTypes.map((type) => (
                    <Button
                      key={type.id}
                      variant="outline"
                      className="justify-start h-auto py-3 px-4"
                      onClick={() => setSelectedType(type)}
                    >
                      <div className="text-left">
                        <div className="font-medium">{type.name}</div>
                        {type.description && (
                          <div className="text-sm text-muted-foreground">{type.description}</div>
                        )}
                      </div>
                    </Button>
                  ))
                )}
              </div>
            </>
          ) : (
            <form onSubmit={handleSubmitRequest}>
              <DialogHeader>
                <DialogTitle>{editingRequest ? "Sửa phiếu" : selectedType.name}</DialogTitle>
                <DialogDescription>{editingRequest ? selectedType.name : selectedType.description}</DialogDescription>
              </DialogHeader>
              <div className="grid gap-4 py-4">
                {editPolicy?.onlyCustomFields && (
                  <p className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
                    Phiếu đã có người duyệt, bạn chỉ được sửa một số trường tùy chỉnh bên dưới.
                  </p>
                )}
                {selectedType.requires_date_range && (
                  <div className="grid grid-cols-2 gap-4">
                    <div className="grid gap-2">
                      <Label>Từ ngày *</Label>
                      <Input
                        type="date"
                        name="from_date"
                        required
                        disabled={editPolicy?.onlyCustomFields}
                        value={rangeFrom}
                        onChange={(e) => {
                          const v = e.target.value
                          setRangeFrom(v)
                          // Chọn "Từ ngày" thì tự điền "Đến ngày" (nghỉ 1 ngày là trường hợp phổ biến)
                          if (v && (!rangeTo || rangeTo < v)) setRangeTo(v)
                        }}
                      />
                    </div>
                    <div className="grid gap-2">
                      <Label>Đến ngày *</Label>
                      <Input
                        type="date"
                        name="to_date"
                        required
                        disabled={editPolicy?.onlyCustomFields}
                        min={rangeFrom || undefined}
                        value={rangeTo}
                        onChange={(e) => setRangeTo(e.target.value)}
                      />
                    </div>
                  </div>
                )}
                {isLeaveSessionType && selectedType.requires_date_range && (
                  <div className="grid gap-2">
                    <Label>Thời gian nghỉ *</Label>
                    <Select
                      value={effectiveLeaveSession}
                      onValueChange={(v) => setLeaveSession(v as LeaveSession)}
                      disabled={editPolicy?.onlyCustomFields}
                    >
                      <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {LEAVE_SESSIONS.map((s) => (
                          <SelectItem key={s} value={s} disabled={isMultiDay && s !== "full"}>
                            {getLeaveSessionLabel(s, selectedType.code)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {leaveSessionTimes && (
                      <>
                        <input type="hidden" name="from_time" value={leaveSessionTimes.from_time} />
                        <input type="hidden" name="to_time" value={leaveSessionTimes.to_time} />
                      </>
                    )}
                    <p className="text-xs text-muted-foreground">
                      {isMultiDay
                        ? "Nghỉ nhiều ngày chỉ chọn được nghỉ cả ngày."
                        : leaveSessionTimes
                          ? `Theo ca làm: ${leaveSessionTimes.from_time} - ${leaveSessionTimes.to_time} (${effectiveLeaveSession === "full" ? "1" : "0,5"} ngày${selectedType.code === "annual_leave" ? " phép" : ""})`
                          : "Chọn ngày nghỉ để xem giờ theo ca làm."}
                    </p>
                  </div>
                )}
                {selectedType.requires_single_date && (
                  <div className="grid gap-2">
                    <Label>{isMakeupRequestType(selectedType.code) ? "Ngày làm bù *" : "Ngày *"}</Label>
                    <Input
                      type="date"
                      name="request_date"
                      required
                      disabled={editPolicy?.onlyCustomFields}
                      defaultValue={editingRequest?.originalData.request_date || ""}
                    />
                  </div>
                )}
                {/* Cho phép chọn ngày thiếu công gốc cho phiếu late_early_makeup */}
                {isMakeupRequestType(selectedType.code) && selectedType.code === "late_early_makeup" && !editPolicy?.onlyCustomFields && (
                  <div className="grid gap-2">
                    <Label>Ngày thiếu công gốc *</Label>
                    <Input
                      type="date"
                      name="linked_deficit_date"
                      required
                      defaultValue={editingRequest?.originalData.custom_data?.[LINKED_DEFICIT_DATE_KEY] as string || ""}
                    />
                    <p className="text-xs text-muted-foreground">
                      Phiếu đăng ký làm bù khi đi muộn hoặc về sớm. Giờ checkout phải sau giờ kết thúc trong phiếu, nếu không sẽ bị tính vi phạm. Chỉ được tạo trong cùng tháng với ngày thiếu công.
                    </p>
                  </div>
                )}
                {isMakeupRequestType(selectedType.code) && selectedType.code === "full_day_makeup" && !editPolicy?.onlyCustomFields && (
                  <div className="grid gap-2">
                    <Label>Ngày thiếu công gốc * (tổng ≤ 1 ngày)</Label>
                    {deficitLinks.map((link, index) => (
                      <div key={index} className="flex items-end gap-2">
                        <div className="grid gap-1 flex-1">
                          <Label className="text-xs">Ngày</Label>
                          <Input
                            type="date"
                            value={link.deficit_date}
                            onChange={(e) => {
                              const next = [...deficitLinks]
                              next[index] = { ...next[index], deficit_date: e.target.value }
                              setDeficitLinks(next)
                            }}
                          />
                        </div>
                        <div className="grid gap-1 w-[100px]">
                          <Label className="text-xs">Số ngày</Label>
                          <Select
                            value={String(link.amount)}
                            onValueChange={(v) => {
                              const next = [...deficitLinks]
                              next[index] = { ...next[index], amount: v === "1" ? 1 : 0.5 }
                              setDeficitLinks(next)
                            }}
                          >
                            <SelectTrigger><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="0.5">0,5</SelectItem>
                              <SelectItem value="1">1</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        {deficitLinks.length > 1 && (
                          <Button type="button" variant="ghost" size="icon" onClick={() => setDeficitLinks(deficitLinks.filter((_, i) => i !== index))}>
                            <X className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    ))}
                    <div className="flex items-center gap-2">
                      <Button type="button" variant="outline" size="sm" onClick={() => setDeficitLinks([...deficitLinks, { deficit_date: "", amount: 0.5 }])}>
                        <Plus className="h-4 w-4 mr-1" />
                        Thêm ngày thiếu công
                      </Button>
                      <span className="text-xs text-muted-foreground">
                        Tổng: {deficitLinks.reduce((s, l) => s + l.amount, 0)} ngày
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Ngày làm bù phải là ngày nghỉ của bạn (Chủ nhật, Thứ 7 theo lịch, ngày lễ hoặc ngày nghỉ công ty).
                    </p>
                  </div>
                )}
                {selectedType.requires_time && (
                  <div className="grid gap-2">
                    <Label>Giờ *</Label>
                    <TimeInput 
                      name="request_time" 
                      required 
                      disabled={editPolicy?.onlyCustomFields}
                      value={editingRequest?.originalData.request_time || undefined}
                    />
                  </div>
                )}
                {selectedType.requires_time_range && !selectedType.allows_multiple_time_slots && selectedType.code !== "full_day_makeup" && !isLeaveSessionType && (
                  <div className="grid grid-cols-2 gap-4">
                    <div className="grid gap-2">
                      <Label>Từ giờ *</Label>
                      <TimeInput 
                        name="from_time" 
                        required 
                        disabled={editPolicy?.onlyCustomFields}
                        value={editingRequest?.originalData.from_time || undefined}
                      />
                    </div>
                    <div className="grid gap-2">
                      <Label>Đến giờ *</Label>
                      <TimeInput 
                        name="to_time" 
                        required 
                        disabled={editPolicy?.onlyCustomFields}
                        value={editingRequest?.originalData.to_time || undefined}
                      />
                    </div>
                  </div>
                )}
                {selectedType.allows_multiple_time_slots && !editPolicy?.onlyCustomFields && (
                  <div className="space-y-3">
                    <Label>Khung giờ *</Label>
                    {timeSlots.map((slot, index) => (
                      <div key={index} className="flex items-end gap-2">
                        <div className="grid gap-1 flex-1">
                          <Label className="text-xs">Từ giờ</Label>
                          <TimeInput
                            value={slot.from_time}
                            onChange={(val) => {
                              const updated = [...timeSlots]
                              updated[index] = { ...updated[index], from_time: val }
                              setTimeSlots(updated)
                            }}
                          />
                        </div>
                        <div className="grid gap-1 flex-1">
                          <Label className="text-xs">Đến giờ</Label>
                          <TimeInput
                            value={slot.to_time}
                            onChange={(val) => {
                              const updated = [...timeSlots]
                              updated[index] = { ...updated[index], to_time: val }
                              setTimeSlots(updated)
                            }}
                          />
                        </div>
                        {timeSlots.length > 1 && (
                          <Button type="button" variant="ghost" size="icon" onClick={() => setTimeSlots(removeTimeSlot(timeSlots, index))}>
                            <X className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    ))}
                    <Button type="button" variant="outline" size="sm" onClick={() => setTimeSlots(addTimeSlot(timeSlots))}>
                      <Plus className="h-4 w-4 mr-1" />
                      Thêm khung giờ
                    </Button>
                  </div>
                )}
                <div className="grid gap-2">
                  <Label>Lý do {selectedType.requires_reason && "*"}</Label>
                  <Textarea 
                    name="reason" 
                    placeholder="Nhập lý do..." 
                    required={selectedType.requires_reason}
                    rows={3}
                    disabled={editPolicy?.onlyCustomFields}
                    defaultValue={editingRequest?.reason || ""}
                  />
                </div>
                {selectedType.requires_attachment && (
                  <div className="grid gap-2">
                    <Label>File đính kèm *</Label>
                    <div className="flex items-center gap-2">
                      <input
                        ref={fileInputRef}
                        type="file"
                        className="hidden"
                        accept=".pdf,.doc,.docx,.jpg,.jpeg,.png"
                        onChange={handleFileUpload}
                      />
                      {!attachmentUrl ? (
                        <Button
                          type="button"
                          variant="outline"
                          className="w-full gap-2"
                          onClick={() => fileInputRef.current?.click()}
                          disabled={uploading || !!editPolicy?.onlyCustomFields}
                        >
                          {uploading ? (
                            <>
                              <Loader2 className="h-4 w-4 animate-spin" />
                              Đang upload...
                            </>
                          ) : (
                            <>
                              <Upload className="h-4 w-4" />
                              Chọn file (PDF, DOC, JPG, PNG - tối đa 5MB)
                            </>
                          )}
                        </Button>
                      ) : (
                        <div className="flex items-center gap-2 w-full p-2 border rounded-md bg-muted/50">
                          <Paperclip className="h-4 w-4 text-muted-foreground" />
                          <span className="flex-1 truncate text-sm">{attachmentName}</span>
                          <Button type="button" variant="ghost" size="sm" disabled={editPolicy?.onlyCustomFields} onClick={handleRemoveAttachment}>
                            <X className="h-4 w-4" />
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                )}
                
                {/* Phần chọn người duyệt - ẩn khi đã qua bước 1 (chỉ được sửa trường tùy chỉnh) */}
                {!editPolicy?.onlyCustomFields && (
                <div className="grid gap-2">
                  <Label className="flex items-center gap-2">
                    <Users className="h-4 w-4" />
                    Người duyệt *
                  </Label>

                  {/* Chế độ chỉ cần 1 người duyệt */}
                  {(selectedType.approval_mode === "any" || approverStepsMeta.length === 0) && (
                    <>
                      <ApproverSelect
                        approvers={eligibleApprovers}
                        selected={selectedApprovers}
                        onChange={setSelectedApprovers}
                        loading={loadingApprovers}
                        placeholder="Tìm người duyệt..."
                      />
                      {eligibleApprovers.length > 0 && selectedApprovers.length === 0 && (
                        <p className="text-sm text-destructive">Vui lòng chọn ít nhất 1 người duyệt</p>
                      )}
                    </>
                  )}

                  {/* Chế độ duyệt tuần tự theo bước (approval_mode = "all") */}
                  {selectedType.approval_mode === "all" && approverStepsMeta.length > 0 && (
                    <div className="space-y-3">
                      <p className="text-xs text-muted-foreground">
                        Loại phiếu này đang cấu hình duyệt tuần tự theo từng bước. Mỗi bước có thể chọn nhiều người duyệt; chỉ cần 1 người trong bước đó duyệt là sang bước tiếp theo.
                      </p>
                      {approverStepsMeta.map((step, index) => {
                        const stepApprovers = eligibleApprovers.filter(
                          (a) => a.position_level >= step.positionLevel
                        )
                        return (
                          <div key={step.id} className="space-y-1 border rounded-md p-2 bg-muted/40">
                            <p className="text-xs font-medium">
                              Duyệt {index + 1} - {step.positionName} (Tối thiểu Level {step.positionLevel})
                            </p>
                            <ApproverSelect
                              approvers={stepApprovers}
                              selected={stepSelectedApprovers[index] || []}
                              onChange={(ids) => {
                                setStepSelectedApprovers((prev) => {
                                  const next = [...prev]
                                  next[index] = ids
                                  return next
                                })
                              }}
                              loading={loadingApprovers}
                              placeholder="Chọn người duyệt cho bước này..."
                            />
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
                )}

                {/* Custom fields */}
                {selectedType.custom_fields && selectedType.custom_fields.length > 0 && (
                  <div className="space-y-4 border-t pt-4">
                    <Label className="text-sm font-medium">Thông tin bổ sung</Label>
                    {selectedType.custom_fields.map((field) => (
                      <div key={field.id} className="grid gap-2">
                        <Label>
                          {field.label} {field.required && "*"}
                        </Label>
                        {field.type === "text" && (
                          <Input
                            name={`custom_${field.id}`}
                            placeholder={field.placeholder}
                            required={field.required}
                            disabled={
                              !!editingRequest &&
                              (editPolicy?.onlyCustomFields
                                ? !editPolicy.editableCustomFieldIds.includes(field.id)
                                : (editingRequest.originalData.status !== "pending" || !field.editable_while_approving))
                            }
                            defaultValue={editingRequest?.originalData.custom_data?.[field.id] || ""}
                          />
                        )}
                        {field.type === "textarea" && (
                          <Textarea
                            name={`custom_${field.id}`}
                            placeholder={field.placeholder}
                            required={field.required}
                            rows={3}
                            disabled={
                              !!editingRequest &&
                              (editPolicy?.onlyCustomFields
                                ? !editPolicy.editableCustomFieldIds.includes(field.id)
                                : (editingRequest.originalData.status !== "pending" || !field.editable_while_approving))
                            }
                            defaultValue={editingRequest?.originalData.custom_data?.[field.id] || ""}
                          />
                        )}
                        {field.type === "number" && (
                          <Input
                            type="number"
                            name={`custom_${field.id}`}
                            placeholder={field.placeholder}
                            required={field.required}
                            disabled={
                              !!editingRequest &&
                              (editPolicy?.onlyCustomFields
                                ? !editPolicy.editableCustomFieldIds.includes(field.id)
                                : (editingRequest.originalData.status !== "pending" || !field.editable_while_approving))
                            }
                            defaultValue={editingRequest?.originalData.custom_data?.[field.id] || ""}
                          />
                        )}
                        {field.type === "select" && field.options && (
                          <Select
                            name={`custom_${field.id}`}
                            required={field.required}
                            defaultValue={editingRequest?.originalData.custom_data?.[field.id] || ""}
                            disabled={
                              !!editingRequest &&
                              (editPolicy?.onlyCustomFields
                                ? !editPolicy.editableCustomFieldIds.includes(field.id)
                                : (editingRequest.originalData.status !== "pending" || !field.editable_while_approving))
                            }
                          >
                            <SelectTrigger>
                              <SelectValue placeholder={field.placeholder || "Chọn..."} />
                            </SelectTrigger>
                            <SelectContent>
                              {field.options.map((option) => (
                                <SelectItem key={option} value={option}>
                                  {option}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                        {field.type === "image" && (
                          <div className="space-y-2">
                            <input
                              ref={(el) => { customFieldInputRefs.current[field.id] = el }}
                              type="file"
                              className="hidden"
                              accept="image/*"
                              onChange={(e) => handleCustomFieldImageUpload(field.id, e)}
                            />
                            {!customFieldImages[field.id]?.url && !editingRequest?.originalData.custom_data?.[field.id] ? (
                              <Button
                                type="button"
                                variant="outline"
                                className="w-full gap-2"
                                onClick={() => customFieldInputRefs.current[field.id]?.click()}
                                disabled={
                                  uploadingFieldId === field.id ||
                                  (!!editingRequest &&
                                    (editPolicy?.onlyCustomFields ? !editPolicy.editableCustomFieldIds.includes(field.id) : false))
                                }
                              >
                                {uploadingFieldId === field.id ? (
                                  <>
                                    <Loader2 className="h-4 w-4 animate-spin" />
                                    Đang upload...
                                  </>
                                ) : (
                                  <>
                                    <Upload className="h-4 w-4" />
                                    Chọn hình ảnh (tối đa 5MB)
                                  </>
                                )}
                              </Button>
                            ) : (
                              <div className="space-y-2">
                                <div className="relative border rounded-md overflow-hidden">
                                  <img 
                                    src={customFieldImages[field.id]?.url || editingRequest?.originalData.custom_data?.[field.id]} 
                                    alt={field.label}
                                    className="w-full h-40 object-contain bg-muted"
                                  />
                                  <Button 
                                    type="button" 
                                    variant="destructive" 
                                    size="sm" 
                                    className="absolute top-2 right-2"
                                    disabled={
                                      !!editingRequest &&
                                      (editPolicy?.onlyCustomFields ? !editPolicy.editableCustomFieldIds.includes(field.id) : false)
                                    }
                                    onClick={() => handleRemoveCustomFieldImage(field.id)}
                                  >
                                    <X className="h-4 w-4" />
                                  </Button>
                                </div>
                                <p className="text-xs text-muted-foreground truncate">
                                  {customFieldImages[field.id]?.name || "Hình ảnh đã upload"}
                                </p>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {error && <p className="text-sm text-destructive whitespace-pre-line">{error}</p>}
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => { setSelectedType(null); setEditingRequest(null); setEditPolicy(null) }}>Quay lại</Button>
                <Button 
                  type="submit" 
                  disabled={
                    loading ||
                    (!!editPolicy?.onlyCustomFields && (editPolicy.editableCustomFieldIds?.length ?? 0) === 0) ||
                    (!editPolicy?.onlyCustomFields &&
                      ( (selectedType.requires_attachment && !attachmentUrl) ||
                        (selectedType.approval_mode === "any"
                          ? (eligibleApprovers.length > 0 && selectedApprovers.length === 0)
                          : (selectedType.approval_mode === "all" &&
                              approverStepsMeta.length > 0 &&
                              stepSelectedApprovers.filter((id) => !!id).length !== approverStepsMeta.length)
                        )))
                  }
                >
                  {loading ? (editingRequest ? "Đang cập nhật..." : "Đang gửi...") : (editingRequest ? "Cập nhật" : "Gửi phiếu")}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Bộ lọc */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Filter className="h-4 w-4" />
            Bộ lọc
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
            <div className="space-y-2">
              <Label className="text-xs">Tìm kiếm</Label>
              <div className="relative">
                <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
                <Input
                  placeholder="Tìm theo lý do..."
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  className="pl-8"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label className="text-xs">Loại phiếu</Label>
              <Select value={filterType} onValueChange={setFilterType}>
                <SelectTrigger>
                  <SelectValue placeholder="Tất cả" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Tất cả</SelectItem>
                  {typeOptions.map(([code, name]) => (
                    <SelectItem key={code} value={code}>{name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label className="text-xs">Trạng thái</Label>
              <Select value={filterStatus} onValueChange={setFilterStatus}>
                <SelectTrigger>
                  <SelectValue placeholder="Tất cả" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Tất cả</SelectItem>
                  <SelectItem value="pending">Chờ duyệt</SelectItem>
                  <SelectItem value="approved">Đã duyệt</SelectItem>
                  <SelectItem value="rejected">Từ chối</SelectItem>
                  <SelectItem value="cancelled">Đã hủy</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label className="text-xs">Từ ngày</Label>
              <Input type="date" value={filterFromDate} onChange={(e) => setFilterFromDate(e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label className="text-xs">Đến ngày</Label>
              <div className="flex gap-2">
                <Input type="date" value={filterToDate} onChange={(e) => setFilterToDate(e.target.value)} className="flex-1" />
                {hasActiveFilters && (
                  <Button variant="ghost" size="icon" onClick={clearFilters} title="Xóa bộ lọc" className="shrink-0">
                    <X className="h-4 w-4" />
                  </Button>
                )}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Bảng danh sách */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Calendar className="h-5 w-5" />
            Danh sách phiếu ({totalFiltered})
          </CardTitle>
        </CardHeader>
        <CardContent>
          {/* Mobile view - Card layout */}
          <div className="block lg:hidden space-y-3">
            {paginatedRequests.length === 0 ? (
              <div className="text-center text-muted-foreground py-8">
                {hasActiveFilters ? "Không tìm thấy phiếu phù hợp" : "Chưa có phiếu nào"}
              </div>
            ) : (
              paginatedRequests.map((request) => (
                <Card 
                  key={request.id}
                  className="cursor-pointer hover:bg-muted/50"
                  onClick={() => handleViewDetail(request)}
                >
                  <CardContent className="pt-4 space-y-3">
                    {/* Header with type and status */}
                    <div className="flex items-start justify-between gap-2">
                      <Badge variant="secondary">{request.typeName}</Badge>
                      {getStatusBadge(request.status)}
                    </div>

                    {/* Date and time */}
                    <div className="space-y-1 text-sm">
                      {request.fromDate && (
                        <div className="flex items-center gap-2">
                          <Calendar className="h-3 w-3 text-muted-foreground shrink-0" />
                          <span className="text-muted-foreground">
                            {request.fromDate && request.toDate && request.fromDate !== request.toDate ? (
                              <>{formatDateVN(request.fromDate)} - {formatDateVN(request.toDate)}</>
                            ) : (
                              formatDateVN(request.fromDate)
                            )}
                            {" "}({calculateLeaveDays(
                              request.fromDate, 
                              request.toDate, 
                              request.originalData.from_time, 
                              request.originalData.to_time
                            )} ngày)
                          </span>
                        </div>
                      )}
                      {request.time && (
                        <div className="flex items-center gap-2">
                          <Clock className="h-3 w-3 text-muted-foreground shrink-0" />
                          <span className="text-muted-foreground">{request.time}</span>
                        </div>
                      )}
                    </div>

                    {/* Reason */}
                    {request.reason && (
                      <div className="text-sm text-muted-foreground line-clamp-2">
                        {request.reason}
                      </div>
                    )}

                    {/* Attachment */}
                    {request.attachmentUrl && (
                      <a 
                        href={request.attachmentUrl} 
                        target="_blank" 
                        rel="noopener noreferrer"
                        className="text-sm text-blue-600 hover:underline flex items-center gap-1"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Paperclip className="h-3 w-3" />
                        Xem file đính kèm
                      </a>
                    )}

                    {/* Actions */}
                    {request.status === "pending" && (
                      <div className="flex gap-2 pt-2 border-t" onClick={(e) => e.stopPropagation()}>
                        <Button 
                          variant="outline" 
                          size="sm" 
                          onClick={() => handleEdit(request)}
                          className="flex-1"
                        >
                          <Edit className="h-4 w-4 mr-1" />
                          Sửa
                        </Button>
                        <Button 
                          variant="outline" 
                          size="sm" 
                          onClick={() => handleCancel(request)}
                          className="flex-1 text-red-600 border-red-200 hover:bg-red-50"
                        >
                          <X className="h-4 w-4 mr-1" />
                          Hủy
                        </Button>
                      </div>
                    )}
                  </CardContent>
                </Card>
              ))
            )}
          </div>

          {/* Desktop view - Table layout */}
          <div className="hidden lg:block">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Loại phiếu</TableHead>
                <TableHead>Ngày</TableHead>
                <TableHead>Giờ</TableHead>
                <TableHead>Lý do</TableHead>
                <TableHead>File</TableHead>
                <TableHead>Trạng thái</TableHead>
                <TableHead></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {paginatedRequests.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="text-center text-muted-foreground">
                    {hasActiveFilters ? "Không tìm thấy phiếu phù hợp" : "Chưa có phiếu nào"}
                  </TableCell>
                </TableRow>
              ) : (
                paginatedRequests.map((request) => (
                  <TableRow 
                    key={request.id} 
                    className="cursor-pointer hover:bg-muted/50"
                    onClick={() => handleViewDetail(request)}
                  >
                    <TableCell>
                      <Badge variant="secondary">
                        {request.typeName}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      {request.fromDate && request.toDate && request.fromDate !== request.toDate ? (
                        <span>{formatDateVN(request.fromDate)} - {formatDateVN(request.toDate)}</span>
                      ) : request.fromDate ? (
                        formatDateVN(request.fromDate)
                      ) : "-"}
                      {request.fromDate && (
                        <div className="text-xs text-muted-foreground">
                          {calculateLeaveDays(
                            request.fromDate, 
                            request.toDate, 
                            request.originalData.from_time, 
                            request.originalData.to_time
                          )} ngày
                        </div>
                      )}
                    </TableCell>
                    <TableCell>{request.time || "-"}</TableCell>
                    <TableCell className="max-w-[200px] truncate">{request.reason || "-"}</TableCell>
                    <TableCell>
                      {request.attachmentUrl ? (
                        <a 
                          href={request.attachmentUrl} 
                          target="_blank" 
                          rel="noopener noreferrer"
                          className="text-blue-600 hover:underline flex items-center gap-1"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <Paperclip className="h-3 w-3" />
                          Xem
                        </a>
                      ) : "-"}
                    </TableCell>
                    <TableCell>{getStatusBadge(request.status)}</TableCell>
                    <TableCell>
                      {request.status === "pending" && (
                        <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
                          <Button variant="ghost" size="sm" onClick={() => handleEdit(request)} title="Sửa phiếu">
                            <Edit className="h-4 w-4" />
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => handleCancel(request)} title="Hủy phiếu">
                            <X className="h-4 w-4" />
                          </Button>
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
          </div>
          
          <DataPagination
            currentPage={currentPage}
            totalPages={totalPages}
            onPageChange={setPage}
            pageSize={pageSize}
            onPageSizeChange={setPageSize}
            totalItems={totalFiltered}
          />
        </CardContent>
      </Card>

      {/* Dialog xem chi tiết phiếu */}
      <Dialog open={viewDialogOpen} onOpenChange={(o) => { setViewDialogOpen(o); if (!o) { setViewingRequest(null); setAssignedApprovers([]) } }}>
        <DialogContent className={MOBILE_FRIENDLY_DIALOG}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FileText className="h-5 w-5" />
              Chi tiết phiếu
            </DialogTitle>
            <DialogDescription>
              {viewingRequest?.typeName}
            </DialogDescription>
          </DialogHeader>
          
          {viewingRequest && (
            <div className="space-y-4">
              {/* Trạng thái */}
              <div className="flex items-center justify-between p-3 bg-muted/50 rounded-lg">
                <span className="text-sm text-muted-foreground">Trạng thái</span>
                {getStatusBadge(viewingRequest.status)}
              </div>

              {/* Thông tin ngày giờ */}
              <div className="space-y-3">
                {viewingRequest.fromDate && (
                  <div className="flex items-start gap-3">
                    <Calendar className="h-4 w-4 mt-0.5 text-muted-foreground" />
                    <div>
                      <p className="text-sm font-medium">Ngày</p>
                      <p className="text-sm text-muted-foreground">
                        {viewingRequest.fromDate && viewingRequest.originalData.to_date && viewingRequest.fromDate !== viewingRequest.originalData.to_date ? (
                          <>
                            {formatDateVN(viewingRequest.fromDate)} - {formatDateVN(viewingRequest.originalData.to_date)}
                            <span className="ml-2">
                              ({calculateLeaveDays(
                                viewingRequest.fromDate, 
                                viewingRequest.originalData.to_date, 
                                viewingRequest.originalData.from_time, 
                                viewingRequest.originalData.to_time
                              )} ngày)
                            </span>
                          </>
                        ) : (
                          formatDateVN(viewingRequest.fromDate)
                        )}
                      </p>
                    </div>
                  </div>
                )}

                {viewingRequest.time && (
                  <div className="flex items-start gap-3">
                    <Clock className="h-4 w-4 mt-0.5 text-muted-foreground" />
                    <div>
                      <p className="text-sm font-medium">Giờ</p>
                      {(() => {
                        const slots = getTimeSlotsWithFallback(
                          viewingRequest.originalData.time_slots,
                          viewingRequest.originalData.from_time,
                          viewingRequest.originalData.to_time
                        )
                        if (slots.length > 1) {
                          return (
                            <div className="space-y-1">
                              {slots.map((slot, i) => (
                                <p key={i} className="text-sm text-muted-foreground">
                                  Khung {i + 1}: {slot.from_time} - {slot.to_time}
                                </p>
                              ))}
                            </div>
                          )
                        }
                        return <p className="text-sm text-muted-foreground">{viewingRequest.time}</p>
                      })()}
                    </div>
                  </div>
                )}

                {viewingRequest.originalData.custom_data?.[LINKED_DEFICIT_LINKS_KEY] && Array.isArray(viewingRequest.originalData.custom_data[LINKED_DEFICIT_LINKS_KEY]) && (
                  <div className="flex items-start gap-3">
                    <Calendar className="h-4 w-4 mt-0.5 text-muted-foreground" />
                    <div>
                      <p className="text-sm font-medium">Ngày thiếu công gốc</p>
                      <ul className="text-sm text-muted-foreground list-disc pl-4">
                        {getMakeupDeficitLinks(viewingRequest.originalData.custom_data as Record<string, unknown>).map((link, idx) => (
                          <li key={`${link.deficit_date}-${idx}`}>
                            {formatDateVN(link.deficit_date)} – {link.amount} ngày
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}

                {viewingRequest.originalData.custom_data?.[LINKED_DEFICIT_DATE_KEY] && !viewingRequest.originalData.custom_data?.[LINKED_DEFICIT_LINKS_KEY] && (
                  <div className="flex items-start gap-3">
                    <Calendar className="h-4 w-4 mt-0.5 text-muted-foreground" />
                    <div>
                      <p className="text-sm font-medium">Ngày thiếu công gốc</p>
                      <p className="text-sm text-muted-foreground">
                        {formatDateVN(viewingRequest.originalData.custom_data[LINKED_DEFICIT_DATE_KEY])}
                      </p>
                    </div>
                  </div>
                )}

                {viewingRequest.reason && (
                  <div className="flex items-start gap-3">
                    <FileText className="h-4 w-4 mt-0.5 text-muted-foreground" />
                    <div>
                      <p className="text-sm font-medium">Lý do</p>
                      <p className="text-sm text-muted-foreground whitespace-pre-wrap">{viewingRequest.reason}</p>
                    </div>
                  </div>
                )}

                {viewingRequest.attachmentUrl && (
                  <div className="flex items-start gap-3">
                    <Paperclip className="h-4 w-4 mt-0.5 text-muted-foreground" />
                    <div>
                      <p className="text-sm font-medium">File đính kèm</p>
                      <a 
                        href={viewingRequest.attachmentUrl} 
                        target="_blank" 
                        rel="noopener noreferrer"
                        className="text-sm text-blue-600 hover:underline"
                      >
                        Xem file
                      </a>
                    </div>
                  </div>
                )}

                {/* Custom fields */}
                {viewingRequest.originalData.custom_data && Object.keys(viewingRequest.originalData.custom_data).length > 0 && (
                  <div className="border-t pt-3 mt-3">
                    <p className="text-sm font-medium mb-2">Thông tin bổ sung</p>
                    {Object.entries(viewingRequest.originalData.custom_data).map(([key, value]) => {
                      if (key === LINKED_DEFICIT_DATE_KEY || key === LINKED_DEFICIT_LINKS_KEY) return null
                      const requestType = requestTypes.find(rt => rt.id === viewingRequest.originalData.request_type_id)
                      const field = requestType?.custom_fields?.find(f => f.id === key)
                      const isImage = field?.type === "image" || (typeof value === "string" && (value.includes("/storage/") || value.match(/\.(jpg|jpeg|png|gif|webp)$/i)))
                      return (
                        <div key={key} className="flex items-start gap-3 mb-2">
                          <div className="text-sm w-full">
                            <span className="text-muted-foreground">{field?.label || key}:</span>
                            {isImage ? (
                              <div className="mt-2">
                                <a href={value} target="_blank" rel="noopener noreferrer">
                                  <img 
                                    src={value} 
                                    alt={field?.label || key}
                                    className="max-w-full h-40 object-contain rounded-md border cursor-pointer hover:opacity-80"
                                  />
                                </a>
                              </div>
                            ) : (
                              <span className="ml-1">{value}</span>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}

                {/* Lý do từ chối */}
                {viewingRequest.status === "rejected" && viewingRequest.originalData.rejection_reason && (
                  <div className="flex items-start gap-3 p-3 bg-red-50 rounded-lg border border-red-200">
                    <XCircle className="h-4 w-4 mt-0.5 text-red-600" />
                    <div>
                      <p className="text-sm font-medium text-red-800">Lý do từ chối</p>
                      <p className="text-sm text-red-700">{viewingRequest.originalData.rejection_reason}</p>
                    </div>
                  </div>
                )}
              </div>

              {/* Danh sách người duyệt */}
              <div className="border-t pt-4">
                <div className="flex items-center gap-2 mb-3">
                  <Users className="h-4 w-4 text-muted-foreground" />
                  <p className="text-sm font-medium">Người duyệt</p>
                </div>
                
                {loadingDetail ? (
                  <div className="flex items-center justify-center py-4">
                    <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                  </div>
                ) : assignedApprovers.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Không có thông tin người duyệt</p>
                ) : (
                  <div className="space-y-2">
                    {assignedApprovers.map((approver, index) => (
                      <div key={approver.id} className="flex items-center justify-between p-2 bg-muted/30 rounded-md">
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-muted-foreground w-5">{index + 1}.</span>
                          <User className="h-4 w-4 text-muted-foreground" />
                          <div>
                            <p className="text-sm font-medium">{approver.approver?.full_name || "N/A"}</p>
                            <p className="text-xs text-muted-foreground">{approver.approver?.employee_code || ""}</p>
                          </div>
                        </div>
                        <div className="flex items-center gap-1">
                          {getApproverStatusIcon(approver.status, approver.auto_approved)}
                          <span className="text-xs">{getApproverStatusText(approver.status, approver.auto_approved)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Hiển thị người duyệt/từ chối cuối cùng khi phiếu đã được xử lý (giống màn người duyệt) */}
                {(viewingRequest.status === "approved" || viewingRequest.status === "rejected") && viewingRequest.originalData.approver && (
                  <div className={`mt-3 p-3 rounded-lg ${viewingRequest.status === "approved" ? "bg-green-50 border border-green-200" : "bg-red-50 border border-red-200"}`}>
                    <div className="flex items-center gap-2">
                      {viewingRequest.status === "approved" ? (
                        <CheckCircle className="h-4 w-4 text-green-600" />
                      ) : (
                        <XCircle className="h-4 w-4 text-red-600" />
                      )}
                      <div>
                        <p className={`text-sm font-medium ${viewingRequest.status === "approved" ? "text-green-800" : "text-red-800"}`}>
                          {viewingRequest.status === "approved" ? "Đã duyệt bởi" : "Đã từ chối bởi"}: {viewingRequest.originalData.approver.full_name}
                        </p>
                        {viewingRequest.originalData.approved_at && (
                          <p className={`text-xs ${viewingRequest.status === "approved" ? "text-green-600" : "text-red-600"}`}>
                            Lúc: {new Date(viewingRequest.originalData.approved_at).toLocaleString("vi-VN")}
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Thời gian tạo */}
              <div className="border-t pt-3 text-xs text-muted-foreground">
                Tạo lúc: {new Date(viewingRequest.createdAt).toLocaleString("vi-VN")}
              </div>
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setViewDialogOpen(false)}>
              Đóng
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
