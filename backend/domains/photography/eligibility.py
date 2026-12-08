"""Session types only some dogs can be booked into online.

One rule so far: a "training graduates" session type (The Graduate) is for a
dog that has completed a training program.

"Completed" is the enrollment's own status (`dog_programs.status ==
"completed"`), the same fact the trophies and program prerequisites read:

  * an in-person or hybrid program is completed when staff graduate the dog;
  * an Online School program is completed when its last lesson is finished;
  * a program that was reopened is "active" again, so it no longer counts.

`graduation_ready` is NOT completed: it only tells staff a dog is ready.

The rule is about the DOG being photographed, not the family: a family with
one graduate cannot book the graduation session for their other dog.

Staff are never held to it. They can book the session for any dog, which is
how an exception is made.
"""
from __future__ import annotations

from typing import Iterable, List, Optional

from domains.photography import service_fields

COMPLETED = "completed"


async def graduate_dog_ids(db, dog_ids: Iterable[str]) -> List[str]:
    """Which of these dogs have completed a training program."""
    wanted = [d for d in dict.fromkeys(dog_ids or []) if d]
    if not wanted:
        return []
    rows = await db.dog_programs.find({"dog_id": {"$in": wanted}, "status": COMPLETED}, {"_id": 0, "dog_id": 1}).to_list(None)
    done = {r.get("dog_id") for r in rows}
    return [d for d in wanted if d in done]


async def dog_may_book(db, service: Optional[dict], dog_id: Optional[str]) -> bool:
    """Whether a client may book this dog into this session type."""
    if not service_fields.graduates_only(service):
        return True
    return bool(dog_id) and bool(await graduate_dog_ids(db, [dog_id]))


def refusal_words(service: Optional[dict]) -> str:
    name = (service or {}).get("name") or "This session"
    return (f"{name} is for dogs who have completed a Sit Happens training program. "
            "Once your dog has graduated you can book it here. If you think your dog should qualify, please contact us.")


async def client_graduate_dog_ids(db, client_id: Optional[str]) -> List[str]:
    """The client's own dogs that have completed a training program."""
    if not client_id:
        return []
    dogs = await db.dogs.find({"owner_id": client_id}, {"_id": 0, "id": 1}).to_list(None)
    return await graduate_dog_ids(db, [d.get("id") for d in dogs])
