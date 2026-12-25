import { staffCover } from '../../proxy';

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return staffCover(req, (await params).id, 'book');
}
