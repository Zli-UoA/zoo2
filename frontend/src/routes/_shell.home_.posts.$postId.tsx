import { createFileRoute } from "@tanstack/react-router";
import { HomeScreen } from "../components/home/HomeScreen";
import { HomeVisibilityGate } from "./-homeVisibilityGate";
export const Route = createFileRoute("/_shell/home_/posts/$postId")({
  component: PostPage,
});
function PostPage() {
  const { postId } = Route.useParams();
  return (
    <HomeVisibilityGate>
      <HomeScreen key={postId} postId={postId} />
    </HomeVisibilityGate>
  );
}
