import { api } from './api';
import type { BudgetPresentation, CompressionPreview, CompressionPreviewInput } from '@/types/compression-studio';

export const compressionStudioClient = {
  // The admin alias uses the existing admin-token selection, not the tenant-token fallback.
  preview: (body: CompressionPreviewInput) => api<CompressionPreview>('/admin/compression/preview', { method: 'POST', body }),
  budgets: () => api<BudgetPresentation>('/admin/compression/budgets'),
};
