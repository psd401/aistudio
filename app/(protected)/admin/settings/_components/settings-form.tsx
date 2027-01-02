"use client"

import { useEffect, useState, startTransition } from "react"
import { useForm, useWatch } from "react-hook-form"
import { zodResolver } from "@hookform/resolvers/zod"
import * as z from "zod"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import type { Setting } from "@/actions/db/settings-actions"
import { meridianPortalClassName } from "@/lib/meridian/fonts"

const formSchema = z.object({
  key: z.string().min(1, "Key is required").regex(/^[A-Z][\dA-Z_]*$/, "Key must start with uppercase letter, and contain only uppercase letters, numbers, and underscores"),
  value: z.string().nullable(),
  description: z.string().nullable(),
  category: z.string().nullable(),
  isSecret: z.boolean()
})

type FormValues = z.infer<typeof formSchema>

interface SettingsFormProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSave: (data: FormValues) => Promise<void>
  setting: Setting | null
}
const categories = [
  { value: "ai", label: "AI Configuration" },
  { value: "ai_providers", label: "AI Providers" },
  { value: "branding", label: "Branding" },
  { value: "storage", label: "Storage" },
  { value: "Content Platform", label: "Content Platform" },
  { value: "external_services", label: "External Services" },
  { value: "embeddings", label: "Embeddings" },
  { value: "voice", label: "Voice Mode" },
]

const commonSettings = [
  { key: "AZURE_OPENAI_KEY", category: "ai_providers", description: "Azure OpenAI API key for GPT models", isSecret: true },
  { key: "AZURE_OPENAI_ENDPOINT", category: "ai_providers", description: "Azure OpenAI endpoint URL", isSecret: false },
  { key: "AZURE_OPENAI_RESOURCENAME", category: "ai_providers", description: "Azure OpenAI resource name", isSecret: false },
  { key: "BEDROCK_ACCESS_KEY_ID", category: "ai_providers", description: "AWS Bedrock access key ID", isSecret: true },
  { key: "BEDROCK_SECRET_ACCESS_KEY", category: "ai_providers", description: "AWS Bedrock secret access key", isSecret: true },
  { key: "BEDROCK_REGION", category: "ai_providers", description: "AWS Bedrock region (e.g., us-east-1)", isSecret: false },
  { key: "GOOGLE_API_KEY", category: "ai_providers", description: "Google AI API key for Gemini models", isSecret: true },
  { key: "OPENAI_API_KEY", category: "ai_providers", description: "OpenAI API key for GPT models", isSecret: true },
  { key: "LATIMER_API_KEY", category: "ai_providers", description: "Latimer.ai API key", isSecret: true },
  { key: "NEXUS_ROUTER_MODE", category: "ai", description: "Nexus model router mode: active, shadow, or off", isSecret: false },
  { key: "ASSISTANT_ARCHITECT_ROUTER_MODE", category: "ai", description: "Assistant Architect model router mode: active, shadow, or off", isSecret: false },
  { key: "NEXUS_ROUTER_CONFIG_V1", category: "ai", description: "JSON configuration for Nexus classifier, family/tier candidates, and web-search/image/PSD-data specialists", isSecret: false },
  { key: "EMBEDDING_MODEL_PROVIDER", category: "embeddings", description: "Repository embedding provider: amazon-bedrock, openai, or azure", isSecret: false },
  { key: "EMBEDDING_MODEL_ID", category: "embeddings", description: "Model ID used for repository indexing and semantic queries", isSecret: false },
  { key: "EMBEDDING_DIMENSIONS", category: "embeddings", description: "Embedding dimensions; must match the selected model and database vector column", isSecret: false },
  { key: "EMBEDDING_MAX_TOKENS", category: "embeddings", description: "Maximum embedding input tokens before segmentation", isSecret: false },
  { key: "EMBEDDING_BATCH_SIZE", category: "embeddings", description: "Maximum texts per provider batch when batching is supported", isSecret: false },
  { key: "S3_BUCKET", category: "storage", description: "AWS S3 bucket name for document storage", isSecret: false },
  { key: "AWS_REGION", category: "storage", description: "AWS region for S3 operations", isSecret: false },
  { key: "AGENT_GOALS_ENABLED", category: "agent", description: "Let staff give the Google Chat agent goals to check on. Only true turns goals on; any other value stops every goal check", isSecret: false },
  { key: "CONTENT_PLATFORM_ENABLED", category: "Content Platform", description: "Enable the unified repository content platform", isSecret: false },
  { key: "CONTENT_DUAL_WRITE_ENABLED", category: "Content Platform", description: "Write canonical content records alongside legacy repository processing", isSecret: false },
  { key: "CONTENT_READ_V2_ENABLED", category: "Content Platform", description: "Read repository search results from active canonical index generations", isSecret: false },
  { key: "CONTENT_REPOSITORY_CUTOVER_ENABLED", category: "Content Platform", description: "Cut Repository Manager over to canonical uploads and retrieval", isSecret: false },
  { key: "CONTENT_NEXUS_CUTOVER_ENABLED", category: "Content Platform", description: "Cut Nexus attachments over to canonical private repositories", isSecret: false },
  { key: "CONTENT_ASSISTANT_ARCHITECT_CUTOVER_ENABLED", category: "Content Platform", description: "Cut Assistant Architect document ingestion over to canonical repositories", isSecret: false },
  { key: "CONTENT_RETRIEVAL_SHADOW_ENABLED", category: "Content Platform", description: "Compare legacy and canonical Repository Manager retrieval", isSecret: false },
  { key: "CONTENT_LEGACY_RETIREMENT_ENABLED", category: "Content Platform", description: "Disable legacy content writes after verified migration and recovery window", isSecret: false },
  { key: "CONTENT_MIGRATION_RECOVERY_DAYS", category: "Content Platform", description: "Minimum rollback and quiet window before legacy retirement", isSecret: false },
  { key: "NEXUS_ATTACHMENT_RETENTION_DAYS", category: "Content Platform", description: "Days to retain private one-off Nexus attachment repositories", isSecret: false },
  { key: "NEXUS_CONVERSATION_RETENTION_DAYS", category: "Content Platform", description: "Days since the last message before a Nexus conversation is permanently deleted. Empty or 0 disables auto-deletion; conversations marked Keep (or pinned) are never deleted", isSecret: false },
  { key: "CONTENT_DELETION_GRACE_DAYS", category: "Content Platform", description: "Recovery window before expired content is physically deleted", isSecret: false },
  { key: "CONTENT_MAX_FILE_SIZE_GB", category: "Content Platform", description: "Maximum source upload size in GiB", isSecret: false },
  { key: "CONTENT_MAX_PDF_SIZE_MB", category: "Content Platform", description: "Maximum PDF size for the canonical PDF processor", isSecret: false },
  { key: "CONTENT_MAX_OFFICE_SIZE_MB", category: "Content Platform", description: "Maximum DOCX, XLSX, or PPTX size for the canonical Office processor", isSecret: false },
  { key: "CONTENT_MAX_IMAGE_SIZE_MB", category: "Content Platform", description: "Maximum JPEG, PNG, WebP, GIF, or TIFF size for the canonical image processor", isSecret: false },
  { key: "CONTENT_MAX_MEDIA_HOURS", category: "Content Platform", description: "Maximum audio or video duration in hours (1-4, matching Bedrock Data Automation)", isSecret: false },
  { key: "CONTENT_MALWARE_SCAN_REQUIRED", category: "Content Platform", description: "Require a successful malware policy decision before quarantine release", isSecret: false },
  { key: "CONTENT_OCR_STRATEGY", category: "Content Platform", description: "OCR strategy: auto, textract, or disabled", isSecret: false },
  { key: "CONTENT_IMAGE_CAPTION_MODEL_ID", category: "Content Platform", description: "Amazon Bedrock Nova model used for canonical image descriptions", isSecret: false },
  { key: "CONTENT_VISUAL_INDEX_ENABLED", category: "Content Platform", description: "Enable visual artifact embeddings in canonical index generations", isSecret: false },
  { key: "CONTENT_RETRIEVAL_RERANK_ENABLED", category: "Content Platform", description: "Rerank fused repository candidates with Amazon Bedrock", isSecret: false },
  { key: "CONTENT_RETRIEVAL_RERANK_MODEL_ID", category: "Content Platform", description: "Amazon Bedrock reranking model ID", isSecret: false },
  { key: "CONTENT_RETRIEVAL_CANDIDATE_LIMIT", category: "Content Platform", description: "Dense and lexical candidates considered before reranking (10-100)", isSecret: false },
  { key: "CONTENT_RETRIEVAL_NEIGHBOR_COUNT", category: "Content Platform", description: "Adjacent segments expanded on each side of a result (0-3)", isSecret: false },
  { key: "CONTENT_RETRIEVAL_CONTEXT_TOKENS", category: "Content Platform", description: "Maximum tokenizer-counted retrieval context (500-32000)", isSecret: false },
  { key: "CONTENT_RETRIEVAL_RRF_K", category: "Content Platform", description: "Reciprocal-rank-fusion smoothing constant (1-200)", isSecret: false },
  { key: "CONTENT_RETRIEVAL_MAX_PER_SOURCE", category: "Content Platform", description: "Maximum selected segments per immutable source version", isSecret: false },
  { key: "CONTENT_VISUAL_EMBEDDING_MODEL_ID", category: "Content Platform", description: "Amazon Bedrock Cohere Embed v4 model for multimodal segments", isSecret: false },
  { key: "CONTENT_VISUAL_EMBEDDING_DIMENSIONS", category: "Content Platform", description: "Visual embedding dimensions (currently 1536)", isSecret: false },
  { key: "GOOGLE_CONTENT_SYNC_ENABLED", category: "Content Platform", description: "Enable Google Workspace repository synchronization", isSecret: false },
  { key: "GOOGLE_CONTENT_SYNC_INTERVAL_MINUTES", category: "Content Platform", description: "Google Workspace reconciliation interval in minutes", isSecret: false },
  { key: "GITHUB_ISSUE_TOKEN", category: "external_services", description: "GitHub personal access token for creating issues", isSecret: true },
  { key: "BRANDING_ORG_NAME", category: "branding", description: "Organization name displayed across the application", isSecret: false },
  { key: "BRANDING_APP_NAME", category: "branding", description: "Application name displayed in titles and headers", isSecret: false },
  { key: "BRANDING_PRIMARY_COLOR", category: "branding", description: "Primary brand color as hex value (e.g., #1B365D)", isSecret: false },
  { key: "BRANDING_SUPPORT_URL", category: "branding", description: "Organization website or support URL", isSecret: false },
  { key: "BRANDING_APP_URL", category: "branding", description: "Canonical application URL (e.g., https://ai.example.com) — used in download links and SEO metadata", isSecret: false },
  { key: "VOICE_ENABLED", category: "voice", description: "Global kill switch for voice mode — set to 'true' to enable. New connections are blocked immediately. Active sessions are not terminated — users lose access when their current session ends. Changes may take up to ~5.5 minutes to reach new connections (server cache + HTTP cache).", isSecret: false },
  { key: "VOICE_PROVIDER", category: "voice", description: "Voice provider identifier (e.g., gemini-live)", isSecret: false },
  { key: "VOICE_MODEL", category: "voice", description: "Voice model ID (e.g., gemini-3.8-live)", isSecret: false },
  { key: "VOICE_LANGUAGE", category: "voice", description: "BCP-47 language code for voice conversations (e.g., en-US)", isSecret: false },
  { key: "VOICE_NAME", category: "voice", description: "Provider-specific voice name/ID (leave empty for model default)", isSecret: false },
]

// eslint-disable-next-line max-lines-per-function -- Form component with extensive JSX for multiple field types
export function SettingsForm({ open, onOpenChange, onSave, setting }: SettingsFormProps) {
  const [isSubmitting, setIsSubmitting] = useState(false)
  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      key: "",
      value: null,
      description: null,
      category: null,
      isSecret: false
    }
  })
  const selectedKey = useWatch({ control: form.control, name: "key" })

  useEffect(() => {
    if (!open) {
      // Reset submission state when dialog closes
      startTransition(() => { setIsSubmitting(false) })
    }
    
    if (setting) {
      // If editing a secret with masked value, clear the value field
      const value = (setting.isSecret && setting.value === '••••••••') ? '' : setting.value
      form.reset({
        key: setting.key,
        value: value,
        description: setting.description,
        category: setting.category,
        isSecret: setting.isSecret ?? false
      })
    } else {
      form.reset({
        key: "",
        value: null,
        description: null,
        category: null,
        isSecret: false
      })
    }
  }, [setting, form, open])

  const handleSubmit = async (values: FormValues) => {
    setIsSubmitting(true)
    try {
      await onSave(values)
    } catch {
      // Error is already handled in the parent component
      // Just reset the submitting state
      setIsSubmitting(false)
      return
    }
    setIsSubmitting(false)
  }

  const handleKeySelect = (key: string) => {
    const preset = commonSettings.find(s => s.key === key)
    if (preset) {
      form.setValue("key", preset.key)
      form.setValue("category", preset.category)
      form.setValue("description", preset.description)
      form.setValue("isSecret", preset.isSecret)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={`max-h-[90vh] overflow-y-auto sm:max-w-[600px] ${meridianPortalClassName}`} onInteractOutside={(e) => {
        if (isSubmitting) {
          e.preventDefault()
        }
      }}>
        <DialogHeader>
          <DialogTitle>{setting ? "Edit Setting" : "Add Setting"}</DialogTitle>
          <DialogDescription>
            {setting 
              ? "Update the configuration setting. Changes take effect immediately."
              : "Add a new configuration setting. You can select from common settings or create a custom one."
            }
          </DialogDescription>
        </DialogHeader>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(handleSubmit)} className="space-y-4">
            {!setting && (
              <FormField
                control={form.control}
                name="key"
                render={() => (
                  <FormItem>
                    <FormLabel>Common Settings</FormLabel>
                    <Select onValueChange={handleKeySelect}>
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue placeholder="Select a common setting or enter custom" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent className={meridianPortalClassName}>
                        {commonSettings.map((s) => (
                          <SelectItem key={s.key} value={s.key}>
                            {s.key}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormDescription>
                      Select from common settings to auto-fill fields
                    </FormDescription>
                  </FormItem>
                )}
              />
            )}

            <FormField
              control={form.control}
              name="key"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Key</FormLabel>
                  <FormControl>
                    <Input 
                      {...field} 
                      placeholder="SETTING_KEY" 
                      disabled={!!setting}
                      className="font-mono"
                    />
                  </FormControl>
                  <FormDescription>
                    Uppercase letters, numbers, underscores (e.g., API_KEY, S3_BUCKET)
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="value"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Value</FormLabel>
                  <FormControl>
                    <Textarea
                      {...field}
                      value={field.value || ""}
                      placeholder={
                        setting?.isSecret && setting?.hasValue 
                          ? "Enter new value (leave empty to keep current value)" 
                          : "Enter the setting value"
                      }
                      className="font-mono resize-y"
                      rows={selectedKey === "NEXUS_ROUTER_CONFIG_V1" ? 14 : 3}
                    />
                  </FormControl>
                  <FormDescription>
                    {setting?.isSecret && setting?.hasValue 
                      ? "Current value is hidden. Enter a new value to update, or leave empty to keep the current value."
                      : "The value for this setting. Leave empty to use environment variable fallback."
                    }
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="category"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Category</FormLabel>
                  <Select 
                    onValueChange={field.onChange} 
                    value={field.value || ""}
                  >
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue placeholder="Select a category" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent className={meridianPortalClassName}>
                      {categories.map((cat) => (
                        <SelectItem key={cat.value} value={cat.value}>
                          {cat.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FormDescription>
                    Group related settings together
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="description"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Description</FormLabel>
                  <FormControl>
                    <Textarea
                      {...field}
                      value={field.value || ""}
                      placeholder="Describe what this setting is used for"
                      rows={2}
                    />
                  </FormControl>
                  <FormDescription>
                    Help text to explain the purpose of this setting
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="isSecret"
              render={({ field }) => (
                <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                  <FormControl>
                    <Checkbox
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  </FormControl>
                  <div className="space-y-1 leading-none">
                    <FormLabel>
                      Secret Value
                    </FormLabel>
                    <FormDescription>
                      Mark this setting as secret to hide its value in the UI
                    </FormDescription>
                  </div>
                </FormItem>
              )}
            />

            <div className="flex justify-end gap-3">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={isSubmitting}>
                {isSubmitting ? "Saving..." : (setting ? "Update" : "Create")}
              </Button>
            </div>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}
