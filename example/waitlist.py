from functools import wraps


def valid_counts(policy):
    @wraps(policy)
    def wrapper(seats: int, waiting: int) -> bool:
        if seats < 1 or waiting < 0:
            return False
        return policy(seats, waiting)

    return wrapper


def places_left(waiting: int) -> int:
    return max(0, 12 - waiting)


@valid_counts
def can_join_waitlist(seats: int, waiting: int) -> bool:
    if seats > 4:
        return False
    return seats <= places_left(waiting)
