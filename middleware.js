export default function middleware(request) {
  return new Response(null, { status: 200, headers: { 'x-middleware-next': '1' } });
}
